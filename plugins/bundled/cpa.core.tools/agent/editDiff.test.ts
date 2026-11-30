import { describe, expect, it } from 'vitest'
import {
    applyEditsToNormalizedContent,
    detectLineEnding,
    fuzzyFindText,
    generateDiffString,
    generateUnifiedPatch,
    normalizeForFuzzyMatch,
    normalizeToLF,
    restoreLineEndings,
} from './editDiff.js'

describe('line ending helpers', () => {
    it('detects CRLF when the first newline is CRLF', () => {
        expect(detectLineEnding('a\r\nb\n')).toBe('\r\n')
        expect(detectLineEnding('a\nb\r\n')).toBe('\n')
        expect(detectLineEnding('no-newline')).toBe('\n')
    })

    it('normalizes CRLF/CR to LF and restores CRLF', () => {
        expect(normalizeToLF('a\r\nb\rc\n')).toBe('a\nb\nc\n')
        expect(restoreLineEndings('a\nb\n', '\r\n')).toBe('a\r\nb\r\n')
        expect(restoreLineEndings('a\nb\n', '\n')).toBe('a\nb\n')
    })
})

describe('normalizeForFuzzyMatch', () => {
    it('applies NFKC, trims trailing whitespace, and maps quotes/dashes/spaces', () => {
        const input =
            'ﬁle\u2018x\u2019 \u201C y \u201D \u2013\u2014\u2212\t  \n' +
            'keep\u00A0\u2003\u3000spaces  '
        const normalized = normalizeForFuzzyMatch(input)
        // trimEnd removes trailing tab/spaces; space before mapped dashes is kept.
        expect(normalized).toBe("file'x' \" y \" ---\nkeep   spaces")
        // Idempotent for already-normalized text.
        expect(normalizeForFuzzyMatch(normalized)).toBe(normalized)
    })
})

describe('fuzzyFindText', () => {
    it('prefers exact match and falls back to fuzzy', () => {
        const exact = fuzzyFindText('hello world', 'world')
        expect(exact).toMatchObject({
            found: true,
            index: 6,
            matchLength: 5,
            usedFuzzyMatch: false,
            contentForReplacement: 'hello world',
        })

        // Exact fails because content has trailing spaces before the newline.
        const fuzzy = fuzzyFindText('hello world  \n', 'hello world\n')
        expect(fuzzy.found).toBe(true)
        expect(fuzzy.usedFuzzyMatch).toBe(true)
        expect(fuzzy.contentForReplacement).toBe(normalizeForFuzzyMatch('hello world  \n'))
        expect(fuzzy.matchLength).toBe('hello world\n'.length)
    })
})

describe('applyEditsToNormalizedContent', () => {
    it('rejects empty oldText with an index-aware message for multi-edit', () => {
        expect(() =>
            applyEditsToNormalizedContent(
                'abc',
                [
                    { oldText: 'a', newText: 'x' },
                    { oldText: '', newText: 'y' },
                ],
                'a.txt',
            ),
        ).toThrow(/edits\[1\]\.oldText must not be empty/)

        expect(() =>
            applyEditsToNormalizedContent('abc', [{ oldText: '', newText: 'y' }], 'a.txt'),
        ).toThrow(/oldText must not be empty in a\.txt/)
    })

    it('rejects edits that are not found and names the edit index', () => {
        expect(() =>
            applyEditsToNormalizedContent(
                'abcdef',
                [
                    { oldText: 'abc', newText: 'x' },
                    { oldText: 'zzz', newText: 'y' },
                ],
                'a.txt',
            ),
        ).toThrow(/Could not find edits\[1\] in a\.txt/)

        expect(() =>
            applyEditsToNormalizedContent('abcdef', [{ oldText: 'zzz', newText: 'y' }], 'a.txt'),
        ).toThrow(/Could not find the exact text in a\.txt/)
    })

    it('rejects non-unique oldText in the original content', () => {
        expect(() =>
            applyEditsToNormalizedContent(
                'foo bar foo',
                [{ oldText: 'foo', newText: 'baz' }],
                'dup.txt',
            ),
        ).toThrow(/Found 2 occurrences of the text in dup\.txt/)

        expect(() =>
            applyEditsToNormalizedContent(
                'aa aa',
                [
                    { oldText: 'aa', newText: 'b' },
                    { oldText: 'zz', newText: 'c' },
                ],
                'dup.txt',
            ),
        ).toThrow(/Found 2 occurrences of edits\[0\]/)
    })

    it('counts overlapping matches via indexOf+1 (aaa/aa is duplicate)', () => {
        expect(() =>
            applyEditsToNormalizedContent(
                'aaa',
                [{ oldText: 'aa', newText: 'b' }],
                'overlap-occ.txt',
            ),
        ).toThrow(/Found 2 occurrences of the text in overlap-occ\.txt/)
    })

    it('rejects non-empty oldText that fuzzy-normalizes to empty (no zero-length insert)', () => {
        expect(() =>
            applyEditsToNormalizedContent(
                'hello world',
                [{ oldText: '   ', newText: 'x' }],
                'empty-fuzzy.txt',
            ),
        ).toThrow(/oldText must not be empty/)
    })

    it('rejects edits that overlap in the original content', () => {
        expect(() =>
            applyEditsToNormalizedContent(
                'abcdef',
                [
                    { oldText: 'abcd', newText: 'x' },
                    { oldText: 'cdef', newText: 'y' },
                ],
                'a.txt',
            ),
        ).toThrow(/overlap/)
    })

    it('matches every edit against the same original content (not incremental)', () => {
        const { newContent } = applyEditsToNormalizedContent(
            'one two three',
            [
                { oldText: 'one', newText: '1' },
                { oldText: 'two', newText: '2' },
                { oldText: 'three', newText: '3' },
            ],
            'a.txt',
        )
        expect(newContent).toBe('1 2 3')

        // Second edit must not depend on the first replacement having been applied.
        expect(() =>
            applyEditsToNormalizedContent(
                'abc',
                [
                    { oldText: 'abc', newText: 'xyz' },
                    { oldText: 'xyz', newText: 'nope' },
                ],
                'a.txt',
            ),
        ).toThrow(/Could not find edits\[1\]/)
    })

    it('applies multiple exact edits in reverse so offsets stay stable', () => {
        const { baseContent, newContent } = applyEditsToNormalizedContent(
            'alpha beta gamma',
            [
                { oldText: 'alpha', newText: 'A' },
                { oldText: 'gamma', newText: 'G' },
            ],
            'a.txt',
        )
        expect(baseContent).toBe('alpha beta gamma')
        expect(newContent).toBe('A beta G')
    })

    it('rejects replacements that produce no content change', () => {
        expect(() =>
            applyEditsToNormalizedContent(
                'same',
                [{ oldText: 'same', newText: 'same' }],
                'a.txt',
            ),
        ).toThrow(/No changes made to a\.txt/)

        expect(() =>
            applyEditsToNormalizedContent(
                'ab',
                [
                    { oldText: 'a', newText: 'a' },
                    { oldText: 'b', newText: 'b' },
                ],
                'a.txt',
            ),
        ).toThrow(/No changes made to a\.txt/)
    })

    it('fuzzy-matches trailing whitespace while preserving untouched lines', () => {
        // oldText includes the newline so exact match fails against trailing spaces.
        const original = 'keep-trail  \nchange-me  \nkeep-trail  \n'
        const { newContent } = applyEditsToNormalizedContent(
            original,
            [{ oldText: 'change-me\n', newText: 'changed\n' }],
            'ws.txt',
        )
        expect(newContent).toBe('keep-trail  \nchanged\nkeep-trail  \n')
    })

    it('fuzzy-matches smart quotes, dashes, and special spaces', () => {
        const original = 'say \u201Chello\u201D \u2013 world\u00A0!\n'
        const { newContent } = applyEditsToNormalizedContent(
            original,
            [{ oldText: 'say "hello" - world !', newText: 'greet' }],
            'q.txt',
        )
        expect(newContent).toBe('greet\n')
    })

    it('handles NFKC ligature expansion without losing uniqueness of the real occurrence', () => {
        // U+FB01 LATIN SMALL LIGATURE FI → "fi" under NFKC (length expands).
        // Multi-line so the untouched first line keeps its original ligature bytes.
        const original = 'pre ﬁsh\nmid ﬁsh post\n'
        const { newContent } = applyEditsToNormalizedContent(
            original,
            [{ oldText: 'mid fish post', newText: 'mid FISH post' }],
            'lig.txt',
        )
        expect(newContent).toBe('pre ﬁsh\nmid FISH post\n')
    })

    it('rejects duplicate normalized lines in fuzzy space', () => {
        const original = 'row  \nrow  \n'
        expect(() =>
            applyEditsToNormalizedContent(
                original,
                [{ oldText: 'row', newText: 'x' }],
                'dup-fuzzy.txt',
            ),
        ).toThrow(/Found 2 occurrences/)
    })

    it('supports multi-line exact and fuzzy edits spanning lines', () => {
        const original = 'a\nb\nc\n'
        const exact = applyEditsToNormalizedContent(
            original,
            [{ oldText: 'a\nb', newText: 'AB' }],
            'ml.txt',
        )
        expect(exact.newContent).toBe('AB\nc\n')

        const fuzzy = applyEditsToNormalizedContent(
            'a  \nb  \nc\n',
            [{ oldText: 'a\nb', newText: 'AB' }],
            'mlf.txt',
        )
        expect(fuzzy.newContent).toBe('AB\nc\n')
    })

    it('runs the whole batch in fuzzy space when any edit needs fuzzy, mixed with exact', () => {
        const original = 'exact-here\ntrail  \nexact-two\n'
        const { newContent } = applyEditsToNormalizedContent(
            original,
            [
                { oldText: 'exact-here', newText: 'EXACT' },
                // Force fuzzy via trailing-space mismatch around the newline.
                { oldText: 'trail\n', newText: 'TRAIL\n' },
                { oldText: 'exact-two', newText: 'TWO' },
            ],
            'mix.txt',
        )
        expect(newContent).toBe('EXACT\nTRAIL\nTWO\n')
    })

    it('preserves original Unicode on untouched lines when fuzzy rewriting a touched group', () => {
        const original = 'untouched \u201Cline\u201D  \ntarget \u2013 value  \nalso \uFB01ne  \n'
        const { newContent } = applyEditsToNormalizedContent(
            original,
            [{ oldText: 'target - value', newText: 'done' }],
            'preserve.txt',
        )
        expect(newContent).toBe('untouched \u201Cline\u201D  \ndone\nalso \uFB01ne  \n')
    })

    describe('multi-match context preview and lineHint disambiguation', () => {
        it('lists 1-indexed line numbers and +/-2 line context previews on duplicate matches', () => {
            const lines = [
                'const top = 1',
                'function first() {',
                '    const a = 1',
                '    return value',
                '    // after first',
                '}',
                'const mid = 2',
                'function second() {',
                '    const b = 2',
                '    return value',
                '    // after second',
                '}',
            ]
            const content = lines.join('\n') + '\n'

            let message = ''
            try {
                applyEditsToNormalizedContent(
                    content,
                    [{ oldText: '    return value', newText: '    return 42' }],
                    'sample.ts',
                )
            } catch (error) {
                message = (error as Error).message
            }

            expect(message).toContain('Found 2 occurrences of the text in sample.ts.')
            expect(message).toContain('lineHint')
            expect(message).toContain('Match 1 (line 4):')
            expect(message).toContain('  2 | function first() {')
            expect(message).toContain('  3 |     const a = 1')
            expect(message).toContain('> 4 |     return value')
            expect(message).toContain('  5 |     // after first')
            expect(message).toContain('  6 | }')
            expect(message).toContain('Match 2 (line 10):')
            expect(message).toContain('   8 | function second() {')
            expect(message).toContain('   9 |     const b = 2')
            expect(message).toContain('> 10 |     return value')
            expect(message).toContain('  11 |     // after second')
            expect(message).toContain('  12 | }')
        })

        it('caps multi-match previews at 10 occurrences with summary and truncates long lines', () => {
            const longSuffix = 'x'.repeat(220)
            const blocks: string[] = []
            for (let i = 1; i <= 12; i++) {
                blocks.push(`// header ${i}`)
                blocks.push(`const item = TARGET // ${longSuffix}`)
                blocks.push(`// footer ${i}`)
            }
            const content = blocks.join('\n') + '\n'

            let message = ''
            try {
                applyEditsToNormalizedContent(
                    content,
                    [{ oldText: 'TARGET', newText: 'REPLACED' }],
                    'many.ts',
                )
            } catch (error) {
                message = (error as Error).message
            }

            expect(message).toContain('Found 12 occurrences of the text in many.ts.')
            expect(message).toContain('Match 1 (line 2):')
            expect(message).toContain('Match 10 (line 29):')
            expect(message).not.toContain('Match 11')
            expect(message).toContain('... and 2 more occurrence(s)')

            const previewLines = message
                .split('\n')
                .filter((line) => /^[> ]\s+\d+ \| /.test(line))
            expect(previewLines.length).toBeGreaterThan(0)
            for (const line of previewLines) {
                const payload = line.slice(line.indexOf('| ') + 2)
                expect(payload.length).toBeLessThanOrEqual(160)
            }
            expect(message).toContain('...')
        })

        it('shows column numbers when multiple matches start on the same line', () => {
            let message = ''
            try {
                applyEditsToNormalizedContent(
                    'foo bar foo\n',
                    [{ oldText: 'foo', newText: 'baz' }],
                    'same-line.txt',
                )
            } catch (error) {
                message = (error as Error).message
            }
            expect(message).toContain('Match 1 (line 1, col 1):')
            expect(message).toContain('Match 2 (line 1, col 9):')
        })

        it('disambiguates repeated text when lineHint matches exact line or inside a multi-line span', () => {
            const content = [
                'function a() {',
                '    const x = 1',
                '    const y = 2',
                '    return x + y',
                '}',
                'function b() {',
                '    const x = 1',
                '    const y = 2',
                '    return x + y',
                '}',
            ].join('\n') + '\n'

            // Exact line inside the second multi-line block (lines 7-9, hint at line 8 -> distance 0).
            const { newContent } = applyEditsToNormalizedContent(
                content,
                [
                    {
                        oldText: '    const x = 1\n    const y = 2\n    return x + y',
                        newText: '    return 99',
                        lineHint: 8,
                    },
                ],
                'funcs.ts',
            )
            expect(newContent).toBe(
                [
                    'function a() {',
                    '    const x = 1',
                    '    const y = 2',
                    '    return x + y',
                    '}',
                    'function b() {',
                    '    return 99',
                    '}',
                ].join('\n') + '\n',
            )
        })

        it('disambiguates using nearby unique closest match including boundary distance 50', () => {
            const lines = Array.from({ length: 140 }, (_, idx) => `line ${idx + 1}`)
            lines[9] = 'REPEAT' // line 10
            lines[119] = 'REPEAT' // line 120
            const content = lines.join('\n') + '\n'

            // lineHint 14 is 4 lines from line 10 and 106 lines from line 120.
            const nearFirst = applyEditsToNormalizedContent(
                content,
                [{ oldText: 'REPEAT', newText: 'FIRST', lineHint: 14 }],
                'near.txt',
            )
            expect(nearFirst.newContent.split('\n')[9]).toBe('FIRST')
            expect(nearFirst.newContent.split('\n')[119]).toBe('REPEAT')

            // lineHint 70 is 50 lines from line 120 and 60 lines from line 10 (exact boundary 50).
            const boundarySecond = applyEditsToNormalizedContent(
                content,
                [{ oldText: 'REPEAT', newText: 'SECOND', lineHint: 70 }],
                'near.txt',
            )
            expect(boundarySecond.newContent.split('\n')[9]).toBe('REPEAT')
            expect(boundarySecond.newContent.split('\n')[119]).toBe('SECOND')
        })

        it('supports multiple edits targeting different occurrences of the same oldText via lineHint', () => {
            const content = 'a\nDUP\nb\nc\nDUP\nd\n'
            const { newContent } = applyEditsToNormalizedContent(
                content,
                [
                    { oldText: 'DUP', newText: 'ONE', lineHint: 2 },
                    { oldText: 'DUP', newText: 'TWO', lineHint: 5 },
                ],
                'multi-hint.txt',
            )
            expect(newContent).toBe('a\nONE\nb\nc\nTWO\nd\n')
        })

        it('disambiguates repeated text in fuzzy mode while preserving untouched lines', () => {
            const content = 'keep \u201Cquote\u201D  \nval \u2013 x  \nmid\nval \u2013 x  \n'
            const { newContent } = applyEditsToNormalizedContent(
                content,
                [{ oldText: 'val - x', newText: 'updated', lineHint: 4 }],
                'fuzzy-hint.txt',
            )
            expect(newContent).toBe('keep \u201Cquote\u201D  \nval \u2013 x  \nmid\nupdated\n')
        })

        it('formats multi-line match spans and truncates very long multi-line blocks in previews', () => {
            const block = ['line A', 'line B', 'line C', 'line D', 'line E', 'line F'].join('\n')
            const content = `before\n${block}\nmiddle\n${block}\nafter\n`

            let message = ''
            try {
                applyEditsToNormalizedContent(
                    content,
                    [{ oldText: block, newText: 'replaced' }],
                    'long-block.txt',
                )
            } catch (error) {
                message = (error as Error).message
            }
            expect(message).toContain('Found 2 occurrences of the text in long-block.txt.')
            expect(message).toContain('Match 1 (lines 2-7):')
            expect(message).toContain('... (match continues through line 7)')
            expect(message).toContain('Match 2 (lines 9-14):')
            expect(message).toContain('... (match continues through line 14)')
        })

        it('rejects tied lineHint distances with enhanced preview error', () => {
            const lines = Array.from({ length: 20 }, (_, idx) => `line ${idx + 1}`)
            lines[4] = 'DUP' // line 5
            lines[14] = 'DUP' // line 15
            const content = lines.join('\n') + '\n'

            let message = ''
            try {
                applyEditsToNormalizedContent(
                    content,
                    [{ oldText: 'DUP', newText: 'X', lineHint: 10 }],
                    'tie.txt',
                )
            } catch (error) {
                message = (error as Error).message
            }
            expect(message).toContain('Found 2 occurrences of the text in tie.txt.')
            expect(message).toContain('lineHint=10 is ambiguous')
            expect(message).toContain('Match 1 (line 5):')
            expect(message).toContain('Match 2 (line 15):')

            // Two occurrences on the same line also tie at distance 0.
            expect(() =>
                applyEditsToNormalizedContent(
                    'dup and dup\n',
                    [{ oldText: 'dup', newText: 'x', lineHint: 1 }],
                    'same-line-tie.txt',
                ),
            ).toThrow(/lineHint=1 is ambiguous/)
        })

        it('rejects lineHint farther than 50 lines from all matches with enhanced preview error', () => {
            const lines = Array.from({ length: 120 }, (_, idx) => `line ${idx + 1}`)
            lines[4] = 'DUP' // line 5
            lines[19] = 'DUP' // line 20
            const content = lines.join('\n') + '\n'

            // Distance to closest match (line 20) is 51 (> 50).
            let message = ''
            try {
                applyEditsToNormalizedContent(
                    content,
                    [{ oldText: 'DUP', newText: 'X', lineHint: 71 }],
                    'far.txt',
                )
            } catch (error) {
                message = (error as Error).message
            }
            expect(message).toContain('Found 2 occurrences of the text in far.txt.')
            expect(message).toContain('lineHint=71 is too far')
            expect(message).toContain('Match 1 (line 5):')
            expect(message).toContain('Match 2 (line 20):')
        })

        it('ignores valid lineHint when oldText matches uniquely', () => {
            const content = 'line 1\nunique target\nline 3\n'
            const { newContent } = applyEditsToNormalizedContent(
                content,
                [{ oldText: 'unique target', newText: 'updated', lineHint: 999 }],
                'unique.txt',
            )
            expect(newContent).toBe('line 1\nupdated\nline 3\n')
        })

        it('rejects invalid lineHint values even on direct helper calls', () => {
            for (const badHint of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
                expect(() =>
                    applyEditsToNormalizedContent(
                        'a\nb\n',
                        [{ oldText: 'a', newText: 'x', lineHint: badHint }],
                        'bad-hint.txt',
                    ),
                ).toThrow(/lineHint must be a positive integer/)
            }
        })

        it('bounds multi-match previews and resolves lineHint accurately across thousands of matches', () => {
            // 6,000 lines with a common single-character match on every line (6,000+ occurrences).
            const totalLines = 6_000
            const lines = Array.from({ length: totalLines }, (_, idx) => `item_${idx + 1}: ;`)
            // Place two matches on line 10 so Match 10 and Match 11 share line 10.
            lines[9] = 'item_10: ; and ;'
            const content = lines.join('\n') + '\n'

            let message = ''
            try {
                applyEditsToNormalizedContent(
                    content,
                    [{ oldText: ';', newText: ',' }],
                    'huge.ts',
                )
            } catch (error) {
                message = (error as Error).message
            }

            expect(message).toContain(`Found ${totalLines + 1} occurrences of the text in huge.ts.`)
            expect(message).toContain('Match 1 (line 1):')
            expect(message).toContain('Match 10 (line 10, col 10):')
            expect(message).not.toContain('Match 11')
            expect(message).toContain(`... and ${totalLines + 1 - 10} more occurrence(s)`)

            // lineHint targeting a match deep in the file resolves cleanly without scanning previews into memory.
            const targetLines = Array.from({ length: 5_000 }, (_, idx) =>
                idx % 5 === 0 ? `const v${idx + 1} = TOKEN` : `// filler ${idx + 1}`,
            )
            // 1,000 occurrences of TOKEN; line 4996 is index 4995 (4995 % 5 === 0).
            const largeHintContent = targetLines.join('\n') + '\n'
            const applied = applyEditsToNormalizedContent(
                largeHintContent,
                [{ oldText: 'TOKEN', newText: 'UPDATED_TOKEN', lineHint: 4_996 }],
                'huge-hint.ts',
            )
            const resultLines = applied.newContent.split('\n')
            expect(resultLines[4_995]).toBe('const v4996 = UPDATED_TOKEN')
            expect(resultLines[4_990]).toBe('const v4991 = TOKEN')
            expect(resultLines[0]).toBe('const v1 = TOKEN')

            // Single-line file with thousands of occurrences must also complete quickly with bounded previews.
            const singleLine = 'x'.repeat(20_000)
            let singleLineMsg = ''
            try {
                applyEditsToNormalizedContent(
                    singleLine,
                    [{ oldText: 'x', newText: 'y' }],
                    'single-line.txt',
                )
            } catch (error) {
                singleLineMsg = (error as Error).message
            }
            expect(singleLineMsg).toContain('Found 20000 occurrences of the text in single-line.txt.')
            expect(singleLineMsg).toContain('Match 1 (line 1, col 1):')
            expect(singleLineMsg).toContain('Match 10 (line 1, col 10):')
            expect(singleLineMsg).not.toContain('Match 11')
            expect(singleLineMsg).toContain('... and 19990 more occurrence(s)')
        })
    })
})

describe('generateDiffString / generateUnifiedPatch', () => {
    it('builds a numbered context diff and reports the first changed line in the new file', () => {
        const oldContent = 'one\ntwo\nthree\nfour\nfive\n'
        const newContent = 'one\nTWO\nthree\nfour\nfive\n'
        const { diff, firstChangedLine } = generateDiffString(oldContent, newContent, 1)
        expect(firstChangedLine).toBe(2)
        expect(diff).toContain('-2 two')
        expect(diff).toContain('+2 TWO')
        expect(diff).toContain(' 1 one')
        expect(diff).toContain(' 3 three')
    })

    it('numbers context lines from the new/current file after inserts and deletes', () => {
        // Insert a line: context after the insert must use new-file line numbers.
        const inserted = generateDiffString('a\nc\n', 'a\nb\nc\n', 1)
        expect(inserted.firstChangedLine).toBe(2)
        expect(inserted.diff).toContain('+2 b')
        expect(inserted.diff).toContain(' 1 a')
        expect(inserted.diff).toContain(' 3 c')

        // Delete a line: remaining context uses new-file line numbers; removed uses old.
        const deleted = generateDiffString('a\nb\nc\n', 'a\nc\n', 1)
        expect(deleted.firstChangedLine).toBe(2)
        expect(deleted.diff).toContain('-2 b')
        expect(deleted.diff).toContain(' 1 a')
        expect(deleted.diff).toContain(' 2 c')
    })

    it('generates a unified patch without undefined timestamps that describes the change', () => {
        const patch = generateUnifiedPatch('a.txt', 'hello\n', 'hello world\n', 2)
        expect(patch).not.toMatch(/undefined/)
        expect(patch).toContain('--- a.txt')
        expect(patch).toContain('+++ a.txt')
        expect(patch).toContain('-hello')
        expect(patch).toContain('+hello world')
    })

    it('diffs LF-normalized content only (callers normalize first)', () => {
        const { diff, firstChangedLine } = generateDiffString('a\nb\n', 'a\nB\n')
        expect(firstChangedLine).toBe(2)
        expect(diff).toContain('-2 b')
        expect(diff).toContain('+2 B')
    })
})
