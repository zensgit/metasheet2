import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { Script } from 'node:vm'
import * as ts from 'typescript'
import { describe, expect, it, vi } from 'vitest'
import type { RecoveryArchiveRestoreJobQuery } from '../../src/multitable/recovery-archive-restore-jobs'

const attachmentBytes = Buffer.from('synthetic attachment')
const plaintextSha256 = createHash('sha256').update(attachmentBytes).digest('hex')
const sourceVersion = `sha256:${plaintextSha256}`
const adoptedId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const otherId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const input = {
  identity: { sheetId: 'sheet', actorId: 'actor' },
  generationId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  recordId: 'record', attachmentFieldId: 'attachment-field', attachmentId: 'attachment',
  attachmentBytes, attachmentMetadata: { filename: 'synthetic.bin', mimeType: 'application/octet-stream',
    plaintextSha256, sourceVersion },
}
const attachment = {
  record_id: input.recordId, field_id: input.attachmentFieldId,
  filename: input.attachmentMetadata.filename, mime_type: input.attachmentMetadata.mimeType,
  size_bytes: String(attachmentBytes.length), storage_provider: 'local',
  deleted_at: null, blob_purged_at: null, blob_purge_claimed_at: null,
  storage_file_id: adoptedId, storage_path: `${adoptedId}/sha256-${plaintextSha256}`,
  adopted_id: adoptedId, stage_sha256: plaintextSha256,
  stage_source_version: sourceVersion, stage_size_bytes: String(attachmentBytes.length),
}

function loadWitness() {
  const source = readFileSync(new URL('../../scripts/verify-recovery-local-manual-target.mts', import.meta.url), 'utf8')
  const parsed = ts.createSourceFile('manual-target.mts', source, ts.ScriptTarget.ESNext, true)
  const witness = parsed.statements.find(statement =>
    ts.isFunctionDeclaration(statement) && statement.name?.text === 'assertRestoredAttachment')
  assert.ok(witness)
  const program = ts.transpileModule(`${witness.getText(parsed)}\n;assertRestoredAttachment`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  })
  // Exercise the target script's private witness without installing its child process IPC handlers.
  return new Script(program.outputText).runInNewContext({ assert, Buffer }) as (
    query: RecoveryArchiveRestoreJobQuery, expected: typeof input,
    readContentAddressed: (path: string) => Promise<{ bytes: Uint8Array }>,
  ) => Promise<void>
}

const assertRestoredAttachment = loadWitness()

describe('local manual target attachment witness', () => {
  it('reads the one adopted object for the captured attachment', async () => {
    const query = vi.fn<Parameters<RecoveryArchiveRestoreJobQuery>, ReturnType<RecoveryArchiveRestoreJobQuery>>(
      async () => ({ rows: [attachment] }),
    )
    const read = vi.fn(async () => ({ bytes: attachmentBytes }))
    await expect(assertRestoredAttachment(query, input, read)).resolves.toBeUndefined()
    expect(query.mock.calls).toEqual([[expect.stringContaining("s.state='applied'"), [
      input.attachmentId, input.identity.sheetId, input.identity.actorId, input.generationId,
      input.recordId, input.attachmentFieldId,
    ]]])
    expect(read.mock.calls).toEqual([[attachment.storage_path]])
  })

  it.each([
    ['record owner', { record_id: 'other-record' }],
    ['field owner', { field_id: 'other-field' }],
    ['filename', { filename: 'changed.bin' }],
    ['MIME type', { mime_type: 'text/plain' }],
    ['size', { size_bytes: String(attachmentBytes.length + 1) }],
    ['provider', { storage_provider: 'remote' }],
    ['soft deletion', { deleted_at: new Date(0) }],
    ['purged blob', { blob_purged_at: new Date(0) }],
    ['pending blob purge', { blob_purge_claimed_at: new Date(0) }],
    ['storage ID', { storage_file_id: otherId }],
    ['digest in the storage path', { storage_path: `${adoptedId}/sha256-${'0'.repeat(64)}` }],
    ['matching ID and path for a different staged object', {
      storage_file_id: otherId, storage_path: `${otherId}/sha256-${plaintextSha256}`,
    }],
    ['missing adoption', { adopted_id: null }],
    ['staged plaintext digest', { stage_sha256: '0'.repeat(64) }],
    ['staged source version', { stage_source_version: 'sha256:changed' }],
    ['staged size', { stage_size_bytes: String(attachmentBytes.length + 1) }],
  ])('refuses a mismatch in %s even when storage would return the expected bytes', async (_label, change) => {
    const query = vi.fn(async () => ({ rows: [{ ...attachment, ...change }] }))
    const read = vi.fn(async () => ({ bytes: attachmentBytes }))
    await expect(assertRestoredAttachment(query, input, read))
      .rejects.toThrow('RECOVERY_LOCAL_BACKUP_MANUAL_ATTACHMENT_METADATA_MISMATCH')
    expect(read).not.toHaveBeenCalled()
  })

  it.each([
    ['missing', []],
    ['duplicate', [attachment, attachment]],
  ])('refuses %s metadata rows', async (_label, rows) => {
    const query = vi.fn(async () => ({ rows }))
    const read = vi.fn(async () => ({ bytes: attachmentBytes }))
    await expect(assertRestoredAttachment(query, input, read))
      .rejects.toThrow('RECOVERY_LOCAL_BACKUP_MANUAL_ATTACHMENT_METADATA_MISMATCH')
    expect(read).not.toHaveBeenCalled()
  })

  it('refuses different bytes even when the metadata matches', async () => {
    const query = vi.fn(async () => ({ rows: [attachment] }))
    const read = vi.fn(async () => ({ bytes: Buffer.from('other attachment') }))
    await expect(assertRestoredAttachment(query, input, read))
      .rejects.toThrow('RECOVERY_LOCAL_BACKUP_MANUAL_ATTACHMENT_BYTES_MISMATCH')
  })
})
