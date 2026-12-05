import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { verifyMediaPayload } from '../verify-elearning-offline-media.mjs'

test('packager checks Windows x64 identity, corresponding sources and every payload checksum', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'media-payload-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(path.join(root, 'source', 'mingw-runtime-licenses'), { recursive: true })
  const header = Buffer.alloc(70)
  header.write('MZ')
  header.writeUInt32LE(64, 60)
  header.writeUInt32LE(0x4550, 64)
  header.writeUInt16LE(0x8664, 68)
  const provenance = { platform: 'windows-amd64', edition: 'community-test', components: {
    minio: { commit: 'a'.repeat(40) }, mc: { commit: 'b'.repeat(40) }, ffprobe: { version: '9.1' },
  } }
  const files = new Map([
    ['minio.exe', header], ['mc.exe', header], ['ffprobe.exe', header], ['PROVENANCE.json', JSON.stringify(provenance)],
    ...['minio', 'mc', 'ffmpeg', 'go'].map(name => [`source/${name}-LICENSE`, 'fixture']),
    ['source/LLVM-LICENSE', 'fixture'], ['source/mingw-runtime-licenses/COPYING', 'fixture'],
    ['source/go-stdlib.tar.gz', 'fixture'], ['source/minio.tar.gz', 'fixture'], ['source/mc.tar.gz', 'fixture'],
    ['source/go-modules.tar.gz', 'fixture'], ['source/ffmpeg-9.1.tar.xz', 'fixture'], ['source/build.sh', 'fixture'],
  ])
  async function writeManifest() {
    const lines = []
    for (const [name, bytes] of files) {
      await writeFile(path.join(root, name), bytes)
      lines.push(createHash('sha256').update(bytes).digest('hex') + '  ' + name)
    }
    await writeFile(path.join(root, 'SHA256SUMS'), lines.join('\n') + '\n')
  }
  await writeManifest()
  await verifyMediaPayload(root)
  files.set('PROVENANCE.json', JSON.stringify({ ...provenance, components: {
    ...provenance.components, minio: { commit: '7aac2a2c5b7c882e68c1ce017d8256be2feea27f' },
  } }))
  await writeManifest()
  await assert.rejects(verifyMediaPayload(root), /distribution blocked/)
  files.set('PROVENANCE.json', JSON.stringify(provenance))
  await writeManifest()
  await writeFile(path.join(root, 'mc.exe'), 'corrupt')
  await assert.rejects(verifyMediaPayload(root), /checksum mismatch/)
  const wrongArch = Buffer.from(header)
  wrongArch.writeUInt16LE(0xaa64, 68)
  files.set('mc.exe', wrongArch)
  await writeManifest()
  await assert.rejects(verifyMediaPayload(root), /Windows x64/)
  files.set('mc.exe', header)
  files.set('PROVENANCE.json', JSON.stringify({ ...provenance, platform: 'linux-amd64' }))
  await writeManifest()
  await assert.rejects(verifyMediaPayload(root), /provenance/)
  files.set('PROVENANCE.json', JSON.stringify(provenance))
  files.delete('source/minio.tar.gz')
  await rm(path.join(root, 'source/minio.tar.gz'))
  await writeManifest()
  await assert.rejects(verifyMediaPayload(root), /incomplete/)
  if (process.platform !== 'win32') {
    await symlink('PROVENANCE.json', path.join(root, 'linked'))
    await assert.rejects(verifyMediaPayload(root), /link or special file/)
  }
})
