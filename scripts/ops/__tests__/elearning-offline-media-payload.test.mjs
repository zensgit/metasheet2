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
  const provenance = { platform: 'windows-amd64', edition: 'pgsty-silo-test', components: {
    silo: { repo: 'https://github.com/pgsty/silo', commit: '44e848fedf8cec3d8c0da4b1aa8422390a2b7a8b',
      release: 'RELEASE.2026-11-12T00-00-00Z', archiveSha256: '4064756dcea753b21480f985bde045e111e4b68a593a5ad0e4e932625574e8e0' },
    mcli: { repo: 'https://github.com/pgsty/mc', commit: 'a37a9f054fba828a0bbbceb4e9ff247ccf09c28d',
      release: 'RELEASE.2026-11-12T00-00-00Z', archiveSha256: 'dab3b7d61ced27a92a469bfeaf71619c9dd70ed53afb6c313b7d0553b66a4313' },
    ffprobe: { version: '9.1' },
  } }
  const files = new Map([
    ['silo.exe', header], ['mcli.exe', header], ['ffprobe.exe', header], ['PROVENANCE.json', JSON.stringify(provenance)],
    ...['silo', 'mcli', 'ffmpeg'].map(name => [`source/${name}-LICENSE`, 'fixture']),
    ...['go-stdlib.tar.gz', 'go-modules.tar.gz', 'go-LICENSE', 'console.tar.gz', 'elearning-offline-media-source.py'].map(name => ['source/' + name, 'fixture']),
    ['source/LLVM-LICENSE', 'fixture'], ['source/mingw-runtime-licenses/COPYING', 'fixture'],
    ['source/silo.tar.gz', 'fixture'], ['source/mcli.tar.gz', 'fixture'],
    ['source/SOURCES.md', 'fixture'], ['source/ffmpeg-9.1.tar.xz', 'fixture'], ['source/build.sh', 'fixture'],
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
  await assert.rejects(verifyMediaPayload(root), /official release/)
  files.set('PROVENANCE.json', JSON.stringify({ ...provenance, components: {
    ...provenance.components, silo: { commit: '7aac2a2c5b7c882e68c1ce017d8256be2feea27f' },
  } }))
  await writeManifest()
  await assert.rejects(verifyMediaPayload(root), /Unrecognized storage release/)
  files.set('PROVENANCE.json', JSON.stringify(provenance))
  await writeManifest()
  await writeFile(path.join(root, 'mcli.exe'), 'corrupt')
  await assert.rejects(verifyMediaPayload(root), /checksum mismatch/)
  const wrongArch = Buffer.from(header)
  wrongArch.writeUInt16LE(0xaa64, 68)
  files.set('mcli.exe', wrongArch)
  await writeManifest()
  await assert.rejects(verifyMediaPayload(root), /Windows x64/)
  files.set('mcli.exe', header)
  files.set('PROVENANCE.json', JSON.stringify({ ...provenance, platform: 'linux-amd64' }))
  await writeManifest()
  await assert.rejects(verifyMediaPayload(root), /provenance/)
  files.set('PROVENANCE.json', JSON.stringify(provenance))
  files.delete('source/silo.tar.gz')
  await rm(path.join(root, 'source/silo.tar.gz'))
  await writeManifest()
  await assert.rejects(verifyMediaPayload(root), /incomplete/)
  if (process.platform !== 'win32') {
    await symlink('PROVENANCE.json', path.join(root, 'linked'))
    await assert.rejects(verifyMediaPayload(root), /link or special file/)
  }
})
