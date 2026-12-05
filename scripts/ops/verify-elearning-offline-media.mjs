import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { open, readFile, readdir, stat } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const executables = ['minio.exe', 'mc.exe', 'ffprobe.exe']
const sources = ['source/minio.tar.gz', 'source/mc.tar.gz', 'source/go-modules.tar.gz', 'source/ffmpeg-9.1.tar.xz', 'source/build.sh',
  'source/minio-LICENSE', 'source/mc-LICENSE', 'source/ffmpeg-LICENSE', 'source/go-LICENSE',
  'source/go-stdlib.tar.gz', 'source/LLVM-LICENSE', 'source/mingw-runtime-licenses/COPYING']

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
  if (provenance?.platform !== 'windows-amd64' || provenance.edition !== 'community-test' ||
      !/^[a-f0-9]{40}$/.test(provenance.components?.minio?.commit ?? '') ||
      !/^[a-f0-9]{40}$/.test(provenance.components?.mc?.commit ?? '') ||
      provenance.components?.ffprobe?.version !== '9.1') throw new Error('Invalid media provenance')
  if (provenance.components.minio.commit === '7aac2a2c5b7c882e68c1ce017d8256be2feea27f' ||
      provenance.components.minio.repo === 'https://github.com/minio/minio') {
    throw new Error('Upstream community MinIO distribution blocked by GHSA-9c4q-hq6p-c237')
  }
  for (const file of executables) await checkWindowsAmd64(path.join(root, file))
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await verifyMediaPayload(process.argv[2])
  console.info('Windows x64 media payload verified')
}
