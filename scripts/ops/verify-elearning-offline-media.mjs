import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { open, readFile, readdir, stat } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const executables = ['silo.exe', 'mcli.exe', 'ffprobe.exe']
const sources = ['source/silo.tar.gz', 'source/mcli.tar.gz', 'source/ffmpeg-9.1.tar.xz', 'source/build.sh',
  'source/silo-LICENSE', 'source/mcli-LICENSE', 'source/ffmpeg-LICENSE', 'source/SOURCES.md',
  'source/console.tar.gz', 'source/go-modules.tar.gz', 'source/go-stdlib.tar.gz', 'source/go-LICENSE',
  'source/elearning-offline-media-source.py', 'source/LLVM-LICENSE', 'source/mingw-runtime-licenses/COPYING']

const officialExecutables = {
  'silo.exe': 'a239399e79344ef51f79ce81c6e69ffd009d658ed2d5ca6136fc27aa63971ae2',
  'mcli.exe': 'e89bd8300954e465755024dc5fcbdaedf2d7445ba0bf88da9e7a58e10635eed3',
}

const release = 'RELEASE.2026-11-12T00-00-00Z'
const upstream = {
  silo: { repo: 'https://github.com/pgsty/silo', commit: '44e848fedf8cec3d8c0da4b1aa8422390a2b7a8b',
    archiveSha256: '4064756dcea753b21480f985bde045e111e4b68a593a5ad0e4e932625574e8e0' },
  mcli: { repo: 'https://github.com/pgsty/mc', commit: 'a37a9f054fba828a0bbbceb4e9ff247ccf09c28d',
    archiveSha256: 'dab3b7d61ced27a92a469bfeaf71619c9dd70ed53afb6c313b7d0553b66a4313' },
}

async function filesUnder(root, relative = '') {
  const files = []
  for (const entry of await readdir(path.join(root, relative), { withFileTypes: true })) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(entry.name)) throw new Error('Invalid media payload filename')
    const name = path.posix.join(relative, entry.name)
    if (entry.isDirectory()) files.push(...await filesUnder(root, name))
    else if (entry.isFile()) files.push(name)
    else throw new Error('Media payload contains a link or special file')
  }
  return files
}

// Validate the PE architecture as well as the checksums before shipping a Windows kit.
async function checkWindowsAmd64(file) {
  const fd = await open(file, 'r')
  try {
    const header = Buffer.alloc(64)
    if ((await fd.read(header, 0, 64, 0)).bytesRead !== 64 || header.readUInt16LE() !== 0x5a4d) {
      throw new Error('Invalid Windows executable')
    }
    const pe = Buffer.alloc(6)
    if ((await fd.read(pe, 0, 6, header.readUInt32LE(60))).bytesRead !== 6 ||
        pe.readUInt32LE() !== 0x4550 || pe.readUInt16LE(4) !== 0x8664) {
      throw new Error('Expected a Windows x64 executable')
    }
  } finally {
    await fd.close()
  }
}

export async function verifyMediaPayload(root) {
  const files = await filesUnder(root)
  const entries = new Map()
  for (const line of (await readFile(path.join(root, 'SHA256SUMS'), 'utf8')).trimEnd().split(/\r?\n/)) {
    const match = /^([a-fA-F0-9]{64}) [ *](.+)$/.exec(line)
    if (!match || entries.has(match[2])) throw new Error('Invalid media checksum manifest')
    entries.set(match[2], match[1].toLowerCase())
  }
  const payload = files.filter(file => file !== 'SHA256SUMS')
  for (const file of [...executables, 'PROVENANCE.json', ...sources]) {
    if (!payload.includes(file)) throw new Error('Media payload is incomplete')
  }
  if (entries.size !== payload.length) throw new Error('Media manifest file count mismatch')
  for (const file of payload) {
    const absolute = path.join(root, file)
    if (!(await stat(absolute)).size) throw new Error('Empty media payload file')
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(absolute)) hash.update(chunk)
    if (entries.get(file) !== hash.digest('hex')) throw new Error('Media checksum mismatch')
  }
  const provenance = JSON.parse(await readFile(path.join(root, 'PROVENANCE.json'), 'utf8'))
  if (provenance?.platform !== 'windows-amd64' || provenance.edition !== 'pgsty-silo-test' ||
      provenance.components?.ffprobe?.version !== '9.1') throw new Error('Invalid media provenance')
  for (const [name, expected] of Object.entries(upstream)) {
    const component = provenance.components[name]
    if (component?.release !== release || component.repo !== expected.repo ||
        component.commit !== expected.commit || component.archiveSha256 !== expected.archiveSha256) {
      throw new Error('Unrecognized storage release')
    }
  }
  for (const file of executables) await checkWindowsAmd64(path.join(root, file))
  for (const [file, expected] of Object.entries(officialExecutables)) {
    if (entries.get(file) !== expected) throw new Error('Storage binary differs from the official release')
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await verifyMediaPayload(process.argv[2])
  console.info('Windows x64 media payload verified')
}
