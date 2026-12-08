import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { execSync } from 'node:child_process'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT_DIR = path.resolve(__dirname, '..')
const RESOURCES_BIN = path.join(ROOT_DIR, 'resources', 'bin')

// Pin stable versions of ripgrep and fd
const RG_VERSION = '15.2.0' // Latest ripgrep release
const FD_VERSION = '10.4.2' // Latest fd release (darwin-x64 uses 10.3.0 as upstream removed x86_64 macOS runners in 10.4+)

export const TARGETS = {
    'darwin-arm64': {
        os: 'darwin',
        arch: 'arm64',
        rgVersion: RG_VERSION,
        fdVersion: FD_VERSION,
        rgUrl: `https://github.com/BurntSushi/ripgrep/releases/download/${RG_VERSION}/ripgrep-${RG_VERSION}-aarch64-apple-darwin.tar.gz`,
        fdUrl: `https://github.com/sharkdp/fd/releases/download/v${FD_VERSION}/fd-v${FD_VERSION}-aarch64-apple-darwin.tar.gz`,
        binExt: '',
    },
    'darwin-x64': {
        os: 'darwin',
        arch: 'x64',
        rgVersion: RG_VERSION,
        fdVersion: '10.3.0',
        rgUrl: `https://github.com/BurntSushi/ripgrep/releases/download/${RG_VERSION}/ripgrep-${RG_VERSION}-x86_64-apple-darwin.tar.gz`,
        fdUrl: `https://github.com/sharkdp/fd/releases/download/v10.3.0/fd-v10.3.0-x86_64-apple-darwin.tar.gz`,
        binExt: '',
    },
    'linux-arm64': {
        os: 'linux',
        arch: 'arm64',
        rgVersion: RG_VERSION,
        fdVersion: FD_VERSION,
        rgUrl: `https://github.com/BurntSushi/ripgrep/releases/download/${RG_VERSION}/ripgrep-${RG_VERSION}-aarch64-unknown-linux-gnu.tar.gz`,
        fdUrl: `https://github.com/sharkdp/fd/releases/download/v${FD_VERSION}/fd-v${FD_VERSION}-aarch64-unknown-linux-gnu.tar.gz`,
        binExt: '',
    },
    'linux-x64': {
        os: 'linux',
        arch: 'x64',
        rgVersion: RG_VERSION,
        fdVersion: FD_VERSION,
        // Using musl builds for static binary linking and universal Linux distro compatibility
        rgUrl: `https://github.com/BurntSushi/ripgrep/releases/download/${RG_VERSION}/ripgrep-${RG_VERSION}-x86_64-unknown-linux-musl.tar.gz`,
        fdUrl: `https://github.com/sharkdp/fd/releases/download/v${FD_VERSION}/fd-v${FD_VERSION}-x86_64-unknown-linux-musl.tar.gz`,
        binExt: '',
    },
    'win32-arm64': {
        os: 'win32',
        arch: 'arm64',
        rgVersion: RG_VERSION,
        fdVersion: FD_VERSION,
        rgUrl: `https://github.com/BurntSushi/ripgrep/releases/download/${RG_VERSION}/ripgrep-${RG_VERSION}-aarch64-pc-windows-msvc.zip`,
        fdUrl: `https://github.com/sharkdp/fd/releases/download/v${FD_VERSION}/fd-v${FD_VERSION}-aarch64-pc-windows-msvc.zip`,
        binExt: '.exe',
    },
    'win32-x64': {
        os: 'win32',
        arch: 'x64',
        rgVersion: RG_VERSION,
        fdVersion: FD_VERSION,
        rgUrl: `https://github.com/BurntSushi/ripgrep/releases/download/${RG_VERSION}/ripgrep-${RG_VERSION}-x86_64-pc-windows-msvc.zip`,
        fdUrl: `https://github.com/sharkdp/fd/releases/download/v${FD_VERSION}/fd-v${FD_VERSION}-x86_64-pc-windows-msvc.zip`,
        binExt: '.exe',
    },
}

async function downloadFile(url, destPath) {
    const res = await fetch(url, { headers: { 'User-Agent': 'CodingProfessionalAgent-Downloader' } })
    if (!res.ok) {
        throw new Error(`Failed to download ${url}: status ${res.status} ${res.statusText}`)
    }
    const arrayBuffer = await res.arrayBuffer()
    fs.writeFileSync(destPath, Buffer.from(arrayBuffer))
}

export function findFileRecursively(dir, fileName) {
    const entries = fs.readdirSync(dir, { withFileTypes: true })
    for (const entry of entries) {
        const fullPath = path.join(dir, entry.name)
        if (entry.isDirectory()) {
            const found = findFileRecursively(fullPath, fileName)
            if (found) return found
        } else if (entry.isFile() && entry.name === fileName) {
            return fullPath
        }
    }
    return null
}

function findZipEndOfCentralDirectory(buffer) {
    const EOCD_SIGNATURE = 0x06054b50
    const MIN_EOCD_SIZE = 22
    const MAX_COMMENT_LENGTH = 0xffff

    if (buffer.length < MIN_EOCD_SIZE) {
        return -1
    }

    const minOffset = Math.max(0, buffer.length - MIN_EOCD_SIZE - MAX_COMMENT_LENGTH)
    for (let offset = buffer.length - MIN_EOCD_SIZE; offset >= minOffset; offset -= 1) {
        if (buffer.readUInt32LE(offset) !== EOCD_SIGNATURE) {
            continue
        }
        const commentLength = buffer.readUInt16LE(offset + 20)
        if (offset + MIN_EOCD_SIZE + commentLength === buffer.length) {
            return offset
        }
    }
    return -1
}

function resolveSafeZipTargetPath(resolvedDestDir, rawEntryName) {
    const normalized = rawEntryName.replace(/\\/g, '/')
    if (!normalized || normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
        throw new Error(`Refusing to extract unsafe absolute ZIP entry: ${rawEntryName}`)
    }

    const targetPath = path.resolve(resolvedDestDir, normalized)
    const destPrefix = resolvedDestDir.endsWith(path.sep) ? resolvedDestDir : `${resolvedDestDir}${path.sep}`
    const isDirectory = normalized.endsWith('/')
    if (targetPath !== resolvedDestDir && !targetPath.startsWith(destPrefix)) {
        throw new Error(`Refusing to extract ZIP entry outside destination: ${rawEntryName}`)
    }
    if (!isDirectory && targetPath === resolvedDestDir) {
        throw new Error(`Refusing to overwrite destination directory with ZIP entry: ${rawEntryName}`)
    }

    return {
        targetPath,
        isDirectory,
    }
}

/**
 * Extracts a standard ZIP archive using Node.js built-in zlib without shelling
 * out to PowerShell/Expand-Archive or external unzip binaries.
 */
export function extractZipArchive(archivePath, destDir) {
    const CENTRAL_DIR_SIGNATURE = 0x02014b50
    const LOCAL_HEADER_SIGNATURE = 0x04034b50

    const buffer = fs.readFileSync(archivePath)
    const eocdOffset = findZipEndOfCentralDirectory(buffer)
    if (eocdOffset === -1) {
        throw new Error(`Invalid ZIP archive (missing end-of-central-directory record): ${archivePath}`)
    }

    const diskNumber = buffer.readUInt16LE(eocdOffset + 4)
    const centralDirDisk = buffer.readUInt16LE(eocdOffset + 6)
    const entryCount = buffer.readUInt16LE(eocdOffset + 10)
    const centralDirSize = buffer.readUInt32LE(eocdOffset + 12)
    const centralDirOffset = buffer.readUInt32LE(eocdOffset + 16)

    if (diskNumber !== 0 || centralDirDisk !== 0) {
        throw new Error(`Multi-disk ZIP archives are not supported: ${archivePath}`)
    }
    if (entryCount === 0xffff || centralDirSize === 0xffffffff || centralDirOffset === 0xffffffff) {
        throw new Error(`ZIP64 archives are not supported: ${archivePath}`)
    }
    if (centralDirOffset + centralDirSize > eocdOffset) {
        throw new Error(`Corrupt ZIP archive central directory bounds: ${archivePath}`)
    }

    const resolvedDestDir = path.resolve(destDir)
    fs.mkdirSync(resolvedDestDir, { recursive: true })

    let cursor = centralDirOffset
    const centralDirEnd = centralDirOffset + centralDirSize

    for (let i = 0; i < entryCount; i += 1) {
        if (cursor + 46 > centralDirEnd || buffer.readUInt32LE(cursor) !== CENTRAL_DIR_SIGNATURE) {
            throw new Error(`Corrupt ZIP central directory entry at index ${i}: ${archivePath}`)
        }

        const generalPurposeBitFlag = buffer.readUInt16LE(cursor + 8)
        const compressionMethod = buffer.readUInt16LE(cursor + 10)
        const expectedCrc32 = buffer.readUInt32LE(cursor + 16)
        const compressedSize = buffer.readUInt32LE(cursor + 20)
        const uncompressedSize = buffer.readUInt32LE(cursor + 24)
        const fileNameLength = buffer.readUInt16LE(cursor + 28)
        const extraFieldLength = buffer.readUInt16LE(cursor + 30)
        const fileCommentLength = buffer.readUInt16LE(cursor + 32)
        const localHeaderOffset = buffer.readUInt32LE(cursor + 42)

        if ((generalPurposeBitFlag & 0x01) !== 0) {
            throw new Error(`Encrypted ZIP archives are not supported: ${archivePath}`)
        }
        if (
            compressedSize === 0xffffffff ||
            uncompressedSize === 0xffffffff ||
            localHeaderOffset === 0xffffffff
        ) {
            throw new Error(`ZIP64 entries are not supported: ${archivePath}`)
        }

        const nameStart = cursor + 46
        const nameEnd = nameStart + fileNameLength
        const nextCursor = nameEnd + extraFieldLength + fileCommentLength
        if (nextCursor > centralDirEnd) {
            throw new Error(`Truncated ZIP central directory entry at index ${i}: ${archivePath}`)
        }

        const entryName = buffer.subarray(nameStart, nameEnd).toString('utf8')
        cursor = nextCursor

        const { targetPath, isDirectory } = resolveSafeZipTargetPath(resolvedDestDir, entryName)
        if (isDirectory) {
            fs.mkdirSync(targetPath, { recursive: true })
            continue
        }

        if (localHeaderOffset + 30 > buffer.length || buffer.readUInt32LE(localHeaderOffset) !== LOCAL_HEADER_SIGNATURE) {
            throw new Error(`Corrupt ZIP local file header for "${entryName}": ${archivePath}`)
        }

        const localNameLength = buffer.readUInt16LE(localHeaderOffset + 26)
        const localExtraLength = buffer.readUInt16LE(localHeaderOffset + 28)
        const dataStart = localHeaderOffset + 30 + localNameLength + localExtraLength
        const dataEnd = dataStart + compressedSize
        if (dataEnd > buffer.length) {
            throw new Error(`Truncated ZIP file payload for "${entryName}": ${archivePath}`)
        }

        const compressedPayload = buffer.subarray(dataStart, dataEnd)
        let content
        if (compressionMethod === 0) {
            content = compressedPayload
        } else if (compressionMethod === 8) {
            content = zlib.inflateRawSync(compressedPayload)
        } else {
            throw new Error(`Unsupported ZIP compression method ${compressionMethod} for "${entryName}"`)
        }

        if (content.length !== uncompressedSize) {
            throw new Error(
                `ZIP size mismatch for "${entryName}": expected ${uncompressedSize} bytes, got ${content.length}`
            )
        }
        if (typeof zlib.crc32 === 'function') {
            const actualCrc32 = zlib.crc32(content) >>> 0
            if (actualCrc32 !== expectedCrc32) {
                throw new Error(`ZIP CRC32 mismatch for "${entryName}"`)
            }
        }

        fs.mkdirSync(path.dirname(targetPath), { recursive: true })
        fs.writeFileSync(targetPath, content)
    }
}

export function extractArchive(archivePath, destDir) {
    fs.mkdirSync(destDir, { recursive: true })
    const isZip = archivePath.endsWith('.zip')

    if (isZip) {
        extractZipArchive(archivePath, destDir)
    } else {
        execSync(`tar -xzf "${archivePath}" -C "${destDir}"`, { stdio: 'pipe' })
    }
}

async function processTarget(key, config) {
    const targetDir = path.join(RESOURCES_BIN, key)
    fs.mkdirSync(targetDir, { recursive: true })

    const rgBinName = `rg${config.binExt}`
    const fdBinName = `fd${config.binExt}`
    const rgBinPath = path.join(targetDir, rgBinName)
    const fdBinPath = path.join(targetDir, fdBinName)

    if (fs.existsSync(rgBinPath) && fs.existsSync(fdBinPath)) {
        console.log(`[binaries] ${key} is already cached in resources/bin/${key}`)
        return
    }

    const tmpDir = path.join(ROOT_DIR, '.tmp_bin', key)
    fs.mkdirSync(tmpDir, { recursive: true })

    try {
        // 1. ripgrep
        if (!fs.existsSync(rgBinPath)) {
            console.log(`[binaries] Downloading ripgrep (${RG_VERSION}) for ${key}...`)
            const isZip = config.rgUrl.endsWith('.zip')
            const archivePath = path.join(tmpDir, `rg_archive${isZip ? '.zip' : '.tar.gz'}`)
            const extractDir = path.join(tmpDir, 'rg_extracted')
            
            await downloadFile(config.rgUrl, archivePath)
            extractArchive(archivePath, extractDir)

            const foundRg = findFileRecursively(extractDir, rgBinName)
            if (!foundRg) {
                throw new Error(`Could not find ${rgBinName} in extracted ripgrep archive for ${key}`)
            }
            fs.copyFileSync(foundRg, rgBinPath)
            if (config.os !== 'win32') {
                fs.chmodSync(rgBinPath, 0o755)
            }
            console.log(`[binaries] Successfully prepared ${rgBinName} for ${key}`)
        }

        // 2. fd
        if (!fs.existsSync(fdBinPath)) {
            console.log(`[binaries] Downloading fd (${FD_VERSION}) for ${key}...`)
            const isZip = config.fdUrl.endsWith('.zip')
            const archivePath = path.join(tmpDir, `fd_archive${isZip ? '.zip' : '.tar.gz'}`)
            const extractDir = path.join(tmpDir, 'fd_extracted')

            await downloadFile(config.fdUrl, archivePath)
            extractArchive(archivePath, extractDir)

            const foundFd = findFileRecursively(extractDir, fdBinName)
            if (!foundFd) {
                throw new Error(`Could not find ${fdBinName} in extracted fd archive for ${key}`)
            }
            fs.copyFileSync(foundFd, fdBinPath)
            if (config.os !== 'win32') {
                fs.chmodSync(fdBinPath, 0o755)
            }
            console.log(`[binaries] Successfully prepared ${fdBinName} for ${key}`)
        }
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true })
    }
}

async function main() {
    const downloadAll = process.argv.includes('--all')
    const targetArg = process.argv.find(arg => arg.startsWith('--target='))
    const specifiedTarget = targetArg ? targetArg.split('=')[1] : null
    const currentKey = specifiedTarget || `${process.platform}-${process.arch}`

    if (downloadAll) {
        console.log('[binaries] Preparing binaries for all 6 target platforms...')
        for (const [key, config] of Object.entries(TARGETS)) {
            await processTarget(key, config)
        }
    } else {
        const config = TARGETS[currentKey]
        if (!config) {
            console.warn(`[binaries] Platform/arch ${currentKey} is not in target matrix. Skipping binary download.`)
            return
        }
        await processTarget(currentKey, config)
    }
}

function isExecutedDirectly() {
    if (!process.argv[1]) return false
    const entryPath = path.resolve(process.argv[1])
    const currentPath = path.resolve(fileURLToPath(import.meta.url))
    if (process.platform === 'win32') {
        return entryPath.toLowerCase() === currentPath.toLowerCase()
    }
    return entryPath === currentPath
}

if (isExecutedDirectly()) {
    main().catch((err) => {
        console.error('[binaries] Failed to download native binaries:', err)
        process.exit(1)
    })
}
