import { describe, it, expect, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { extractArchive, extractZipArchive, findFileRecursively } from '../scripts/download-binaries.js'

interface ZipEntryInput {
    name: string
    data?: Buffer
    method?: 0 | 8
    useDataDescriptor?: boolean
}

function buildZipBuffer(entries: ZipEntryInput[], comment = ''): Buffer {
    const localParts: Buffer[] = []
    const centralParts: Buffer[] = []
    let localOffset = 0

    for (const entry of entries) {
        const nameBuf = Buffer.from(entry.name, 'utf8')
        const rawData = entry.data ?? Buffer.alloc(0)
        const method = entry.method ?? 0
        const compressedData = method === 8 ? zlib.deflateRawSync(rawData) : rawData
        const crc = zlib.crc32(rawData) >>> 0
        const flags = entry.useDataDescriptor ? 0x0008 : 0x0000

        const localHeader = Buffer.alloc(30)
        localHeader.writeUInt32LE(0x04034b50, 0)
        localHeader.writeUInt16LE(20, 4)
        localHeader.writeUInt16LE(flags, 6)
        localHeader.writeUInt16LE(method, 8)
        localHeader.writeUInt16LE(0, 10)
        localHeader.writeUInt16LE(0, 12)
        localHeader.writeUInt32LE(entry.useDataDescriptor ? 0 : crc, 14)
        localHeader.writeUInt32LE(entry.useDataDescriptor ? 0 : compressedData.length, 18)
        localHeader.writeUInt32LE(entry.useDataDescriptor ? 0 : rawData.length, 22)
        localHeader.writeUInt16LE(nameBuf.length, 26)
        localHeader.writeUInt16LE(0, 28)

        const dataDescriptor = entry.useDataDescriptor ? Buffer.alloc(16) : Buffer.alloc(0)
        if (entry.useDataDescriptor) {
            dataDescriptor.writeUInt32LE(0x08074b50, 0)
            dataDescriptor.writeUInt32LE(crc, 4)
            dataDescriptor.writeUInt32LE(compressedData.length, 8)
            dataDescriptor.writeUInt32LE(rawData.length, 12)
        }

        const centralHeader = Buffer.alloc(46)
        centralHeader.writeUInt32LE(0x02014b50, 0)
        centralHeader.writeUInt16LE(20, 4)
        centralHeader.writeUInt16LE(20, 6)
        centralHeader.writeUInt16LE(flags, 8)
        centralHeader.writeUInt16LE(method, 10)
        centralHeader.writeUInt16LE(0, 12)
        centralHeader.writeUInt16LE(0, 14)
        centralHeader.writeUInt32LE(crc, 16)
        centralHeader.writeUInt32LE(compressedData.length, 20)
        centralHeader.writeUInt32LE(rawData.length, 24)
        centralHeader.writeUInt16LE(nameBuf.length, 28)
        centralHeader.writeUInt16LE(0, 30)
        centralHeader.writeUInt16LE(0, 32)
        centralHeader.writeUInt16LE(0, 34)
        centralHeader.writeUInt16LE(0, 36)
        centralHeader.writeUInt32LE(0, 38)
        centralHeader.writeUInt32LE(localOffset, 42)

        localParts.push(localHeader, nameBuf, compressedData, dataDescriptor)
        centralParts.push(centralHeader, nameBuf)
        localOffset += localHeader.length + nameBuf.length + compressedData.length + dataDescriptor.length
    }

    const centralDirBuf = Buffer.concat(centralParts)
    const commentBuf = Buffer.from(comment, 'utf8')
    const eocd = Buffer.alloc(22)
    eocd.writeUInt32LE(0x06054b50, 0)
    eocd.writeUInt16LE(0, 4)
    eocd.writeUInt16LE(0, 6)
    eocd.writeUInt16LE(entries.length, 8)
    eocd.writeUInt16LE(entries.length, 10)
    eocd.writeUInt32LE(centralDirBuf.length, 12)
    eocd.writeUInt32LE(localOffset, 16)
    eocd.writeUInt16LE(commentBuf.length, 20)

    return Buffer.concat([...localParts, centralDirBuf, eocd, commentBuf])
}

describe('download-binaries ZIP extraction', () => {
    const tempDirs: string[] = []

    function createTempDir(): string {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpa-download-bin-test-'))
        tempDirs.push(dir)
        return dir
    }

    afterEach(() => {
        while (tempDirs.length > 0) {
            const dir = tempDirs.pop()
            if (dir) {
                fs.rmSync(dir, { recursive: true, force: true })
            }
        }
    })

    it('extracts stored and deflated entries including nested directories and ZIP comments', () => {
        const root = createTempDir()
        const zipPath = path.join(root, 'ripgrep-test.zip')
        const destDir = path.join(root, 'extracted')

        const binaryPayload = Buffer.from('MZ-fake-rg-executable-payload-'.repeat(64), 'utf8')
        const readmePayload = Buffer.from('ripgrep readme', 'utf8')

        const zipBuf = buildZipBuffer(
            [
                { name: 'ripgrep-15.2.0-x86_64-pc-windows-msvc/' },
                { name: 'ripgrep-15.2.0-x86_64-pc-windows-msvc/doc/' },
                { name: 'ripgrep-15.2.0-x86_64-pc-windows-msvc/README.md', data: readmePayload, method: 0 },
                { name: 'ripgrep-15.2.0-x86_64-pc-windows-msvc/rg.exe', data: binaryPayload, method: 8, useDataDescriptor: true },
            ],
            'archive trailing comment'
        )
        fs.writeFileSync(zipPath, zipBuf)

        extractArchive(zipPath, destDir)

        const foundRg = findFileRecursively(destDir, 'rg.exe')
        expect(foundRg).toBe(path.join(destDir, 'ripgrep-15.2.0-x86_64-pc-windows-msvc', 'rg.exe'))
        expect(fs.readFileSync(foundRg!)).toEqual(binaryPayload)
        expect(
            fs.readFileSync(path.join(destDir, 'ripgrep-15.2.0-x86_64-pc-windows-msvc', 'README.md'), 'utf8')
        ).toBe('ripgrep readme')
    })

    it('rejects Zip Slip path traversal and unsafe entries', () => {
        const root = createTempDir()
        const destDir = path.join(root, 'extracted')

        const traversalZip = path.join(root, 'traversal.zip')
        fs.writeFileSync(traversalZip, buildZipBuffer([{ name: '../evil.exe', data: Buffer.from('bad'), method: 0 }]))
        expect(() => extractZipArchive(traversalZip, destDir)).toThrow(/outside destination/i)
        expect(fs.existsSync(path.join(root, 'evil.exe'))).toBe(false)

        const driveZip = path.join(root, 'drive.zip')
        fs.writeFileSync(driveZip, buildZipBuffer([{ name: 'C:\\Windows\\evil.exe', data: Buffer.from('bad'), method: 0 }]))
        expect(() => extractZipArchive(driveZip, destDir)).toThrow(/unsafe absolute/i)

        const dotZip = path.join(root, 'dot.zip')
        fs.writeFileSync(dotZip, buildZipBuffer([{ name: '.', data: Buffer.from('bad'), method: 0 }]))
        expect(() => extractZipArchive(dotZip, destDir)).toThrow(/overwrite destination directory/i)
    })

    it('rejects invalid non-ZIP files clearly', () => {
        const root = createTempDir()
        const badZipPath = path.join(root, 'not-a-zip.zip')
        const destDir = path.join(root, 'extracted')

        fs.writeFileSync(badZipPath, '<html>error page</html>', 'utf8')

        expect(() => extractZipArchive(badZipPath, destDir)).toThrow(/Invalid ZIP archive/i)
    })

    it('detects CRC32 corruption inside a ZIP archive', () => {
        const root = createTempDir()
        const zipPath = path.join(root, 'corrupt.zip')
        const destDir = path.join(root, 'extracted')

        const payload = Buffer.from('original-binary-bytes', 'utf8')
        const zipBuf = buildZipBuffer([
            { name: 'rg.exe', data: payload, method: 0 },
        ])

        // Flip a byte inside the stored payload
        const payloadOffset = zipBuf.indexOf(payload)
        expect(payloadOffset).toBeGreaterThan(0)
        zipBuf[payloadOffset] ^= 0xff
        fs.writeFileSync(zipPath, zipBuf)

        expect(() => extractZipArchive(zipPath, destDir)).toThrow(/CRC32 mismatch/i)
    })
})
