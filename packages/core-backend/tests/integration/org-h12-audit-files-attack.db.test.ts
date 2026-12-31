/**
 * MO-H12 independent negative attack suite (fixed head 150b9c1679).
 *
 * Attacks cross-organization isolation of:
 *  - H12-1: /api/files list/info/download/delete/OVERRIDE DELETE, moved uploader, guessing oracle
 *  - H12-2: outdoor punch photoFileId across orgs (required, optional, operationId replay) + approval read
 *  - H12-3: backfillFileOrgs misattribution of legacy outdoor punch photo bound to org A request
 *  - H12-4: multitable_attachments & approval_attachments cross-org read/download/ref/copy + oracle
 *  - H12-5: /api/audit-logs (JSON/CSV/NDJSON) & /api/admin/audit-activity (+export.csv) anti-spoofing
 *  - H12-6a: attendanceAuditMiddleware redelivery org misattribution + hard-rule json:operation_audit_logs.meta
 *  - H12-6b: MX-08 platform user commands (rescrub & delegated scope activation) audit stamped with session org
 *  - H12-6c: /api/multitable/bases/:baseId/history-audit-log oracle + legacy attribution leak
 *  - H12-6d: /api/attendance-admin/audit-logs (+export.csv/+summary) un-scoped read (MX-09 / AOI gap)
 */
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { backfillFileOrgs } from '../../scripts/backfill-file-orgs'
import { HARD_RULE_SPEC, readScanCatalog, runHardRuleCheck } from '../../src/org/hard-rule-scanner'
import { createMultiOrgFixture, type MultiOrgFixture, type Reply } from '../helpers/multi-org-fixture'
import { restoreAttendanceSettingsRow, snapshotAttendanceSettingsRow, type AttendanceSettingsRowSnapshot } from '../utils/attendance-settings-row'

const mode = vi.hoisted(() => ({ strict: true }))
vi.mock('../../src/org/multi-org-mode', async (original) => ({
  ...await original<typeof import('../../src/org/multi-org-mode')>(),
  isMultiOrgStrict: () => mode.strict,
}))
vi.mock('../../src/integrations/dingtalk/client', async (original) => {
  const actual = await original<typeof import('../../src/integrations/dingtalk/client')>()
  const { fakeDingTalkClient } = await import('../org-isolation/entry-points/fake-dingtalk')
  return { ...actual, ...fakeDingTalkClient(() => new actual.DingTalkBusinessError('test', null)) }
})

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
const url = process.env.DATABASE_URL
if (!url && process.env.EXPECT_DB === '1') throw new Error('DATABASE_URL is required when EXPECT_DB=1')

describe.skipIf(!url)('MO-H12 attack: files, outdoor photos, attachments, and audit org isolation', () => {
  const plugin = createRequire(import.meta.url)('../../../../plugins/plugin-attendance/index.cjs') as {
    resetAttendanceSettingsCacheForTests?: () => void
  }
  let fx: MultiOrgFixture
  let storage = ''
  let settings: AttendanceSettingsRowSnapshot | undefined

  let fileA = ''
  let photoA = ''
  let softDeletedA = ''
  let orphanFile = ''
  let movedFileA = ''
  let movedPhotoA = ''
  let aOutdoorApprovalId = ''

  const upload = async (
    actor: 'aMember' | 'bMember' | 'moved',
    data: Buffer,
    name: string,
    mime: string,
  ): Promise<string> => {
    const body = new FormData()
    body.append('file', new Blob([data], { type: mime }), name)
    const reply = await fx.call(actor, 'POST', '/api/files/upload', { body })
    expect(reply.status, reply.text).toBe(200)
    return reply.data.file.id as string
  }

  beforeAll(async () => {
    const tmp = resolve(__dirname, '../../../../tmp')
    await mkdir(tmp, { recursive: true })
    storage = await mkdtemp(resolve(tmp, 'h12-atk-'))
    vi.stubEnv('STORAGE_PATH', storage)
    fx = await createMultiOrgFixture(url!)
    settings = await snapshotAttendanceSettingsRow(fx.db)

    // Pre-seed attendance rules & outdoor approval flows in org A and org B.
    for (const orgId of [fx.orgs.a, fx.orgs.b]) {
      await fx.db.query(
        `INSERT INTO attendance_rules (id, org_id, name, timezone, timezone_version, work_start_time, work_end_time, working_days, is_default)
         SELECT $1, $2, 'h12-atk', 'UTC', 1, '09:00', '18:00', '[1,2,3,4,5]'::jsonb, true
          WHERE NOT EXISTS (SELECT 1 FROM attendance_rules WHERE org_id = $2 AND is_default)`,
        [randomUUID(), orgId],
      )
    }
    mode.strict = false
    for (const admin of ['aAdmin', 'bAdmin'] as const) {
      const flow = await fx.call(admin, 'POST', '/api/attendance/approval-flows', {
        body: { name: `h12-${admin}`, requestType: 'outdoor_punch', isActive: true, steps: [] },
      })
      expect(flow.status, flow.text).toBeLessThan(300)
    }
    const set = await fx.call('aAdmin', 'PUT', '/api/attendance/settings', {
      body: {
        geoFence: { lat: 31.2304, lng: 121.4737, radiusMeters: 100 },
        punchPolicy: { outdoor: { requireApproval: true, requireNote: false, requirePhoto: true, approvalFlowId: '' } },
      },
    })
    expect(set.status, set.text).toBeLessThan(300)
    plugin.resetAttendanceSettingsCacheForTests?.()
    mode.strict = true

    // Upload files before moving `moved` to org B (fx.moveMover() may only be called once).
    fileA = await upload('aMember', Buffer.from('org-a-secret-file'), 'secret-a.txt', 'text/plain')
    photoA = await upload('aMember', PNG, 'photo-a.png', 'image/png')
    softDeletedA = await upload('aMember', Buffer.from('deleted-a'), 'del-a.txt', 'text/plain')
    expect((await fx.call('aMember', 'DELETE', `/api/files/${softDeletedA}`)).status).toBe(200)
    orphanFile = await upload('aMember', Buffer.from('orphan-data'), 'orphan.txt', 'text/plain')
    await fx.db.query('UPDATE files SET org_id = NULL WHERE id = $1', [orphanFile])
    movedFileA = await upload('moved', Buffer.from('moved-a-secret'), 'moved.txt', 'text/plain')
    movedPhotoA = await upload('moved', PNG, 'moved-photo.png', 'image/png')

    // Real outdoor punch in org A referencing photoA.
    const punched = await fx.call('aMember', 'POST', '/api/attendance/punch', {
      body: { eventType: 'check_in', location: { lat: 0, lng: 0 }, photoFileId: photoA },
    })
    expect(punched.status, punched.text).toBe(202)
    aOutdoorApprovalId = (await fx.db.query(
      `SELECT approval_instance_id FROM attendance_requests WHERE user_id = $1 AND org_id = $2 ORDER BY created_at DESC LIMIT 1`,
      [fx.users.aMember, fx.orgs.a],
    )).rows[0]?.approval_instance_id ?? ''
    expect(aOutdoorApprovalId).toBeTruthy()

    // Move `moved` from org A to org B once for the entire file.
    await fx.moveMover()
  }, 600_000)

  beforeEach(() => {
    mode.strict = true
    plugin.resetAttendanceSettingsCacheForTests?.()
  })

  afterAll(async () => {
    mode.strict = true
    if (fx && settings) await restoreAttendanceSettingsRow(fx.db, settings).catch(() => undefined)
    plugin.resetAttendanceSettingsCacheForTests?.()
    await fx?.close()
    vi.unstubAllEnvs()
    if (storage) await rm(storage, { recursive: true, force: true })
  }, 120_000)

  const shape = (reply: Reply) => ({ status: reply.status, code: reply.code, text: reply.text })

  it('H12-1: hides org A, moved-uploader, deleted, and unowned files from org B with identical 404 oracle', async () => {
    const spoof = { 'x-tenant-id': fx.orgs.a }
    const candidates = [fileA, photoA, movedFileA, softDeletedA, orphanFile]
    for (const actor of ['bMember', 'bAdmin', 'moved'] as const) {
      const list = await fx.call(actor, 'GET', `/api/files?orgId=${fx.orgs.a}`, { headers: spoof })
      expect(list.status, list.text).toBe(200)
      for (const id of candidates) expect.soft(list.text, `${actor} list leaked ${id}`).not.toContain(id)

      for (const id of candidates) {
        const missingId = randomUUID()
        const infoMiss = await fx.call(actor, 'GET', `/api/files/${missingId}?orgId=${fx.orgs.a}`, { headers: spoof })
        const infoHit = await fx.call(actor, 'GET', `/api/files/${id}?orgId=${fx.orgs.a}`, { headers: spoof })
        expect.soft(infoMiss.status).toBe(404)
        expect.soft(shape(infoHit), `${actor} GET info ${id}`).toEqual(shape(infoMiss))

        const dlMiss = await fx.call(actor, 'GET', `/api/files/${missingId}/download?orgId=${fx.orgs.a}`, { headers: spoof })
        const dlHit = await fx.call(actor, 'GET', `/api/files/${id}/download?orgId=${fx.orgs.a}`, { headers: spoof })
        expect.soft(shape(dlHit), `${actor} GET download ${id}`).toEqual(shape(dlMiss))

        const delMiss = await fx.call(actor, 'DELETE', `/api/files/${missingId}?orgId=${fx.orgs.a}`, { headers: spoof })
        const delHit = await fx.call(actor, 'DELETE', `/api/files/${id}?orgId=${fx.orgs.a}`, { headers: spoof })
        expect.soft(shape(delHit), `${actor} DELETE ${id}`).toEqual(shape(delMiss))

        const ovMiss = await fx.call(actor, 'POST', `/api/files/${missingId}?orgId=${fx.orgs.a}`, {
          headers: { ...spoof, 'x-http-method-override': 'DELETE' },
        })
        const ovHit = await fx.call(actor, 'POST', `/api/files/${id}?orgId=${fx.orgs.a}`, {
          headers: { ...spoof, 'x-http-method-override': 'DELETE' },
        })
        expect.soft(shape(ovHit), `${actor} OVERRIDE DELETE ${id}`).toEqual(shape(ovMiss))
      }
    }
    expect((await fx.call('aMember', 'GET', `/api/files/${fileA}/download`)).text).toBe('org-a-secret-file')
    expect((await fx.call('aAdmin', 'GET', `/api/files/${movedFileA}/download`)).text).toBe('moved-a-secret')
  })

  it('H12-2: blocks cross-org outdoor punch photo read, reference (required/optional/operationId), and approval peek', async () => {
    const spoof = { 'x-tenant-id': fx.orgs.a }
    const unownedPhoto = await upload('aMember', PNG, 'unowned.png', 'image/png')
    await fx.db.query('UPDATE files SET org_id = NULL WHERE id = $1', [unownedPhoto])
    const photoTargets = [photoA, movedPhotoA, unownedPhoto]

    // Direct /api/files read/download oracle for outdoor photos.
    for (const actor of ['bMember', 'bAdmin', 'moved'] as const) {
      for (const id of photoTargets) {
        const miss = await fx.call(actor, 'GET', `/api/files/${randomUUID()}/download`, { headers: spoof })
        const hit = await fx.call(actor, 'GET', `/api/files/${id}/download`, { headers: spoof })
        expect.soft(shape(hit), `${actor} dl ${id}`).toEqual(shape(miss))
      }
    }

    // Outdoor punch references under requirePhoto=true, requirePhoto=false, and operationId replay frame.
    const checkPunchVariants = async (label: string, withOperationId: boolean) => {
      for (const actor of ['bMember', 'moved'] as const) {
        const before = (await fx.db.query('SELECT count(*)::int AS n FROM attendance_requests WHERE user_id = $1 AND org_id = $2', [fx.users[actor], fx.orgs.b])).rows[0].n
        const buildBody = (photoFileId: string) => ({
          eventType: 'check_in',
          location: { lat: 0, lng: 0 },
          photoFileId,
          ...(withOperationId ? { operationId: `h12-${randomUUID()}` } : {}),
        })
        const miss = await fx.call(actor, 'POST', '/api/attendance/punch', { body: buildBody(randomUUID()), headers: spoof })
        expect.soft([miss.status, miss.code], `${label} ${actor} miss`).toEqual([422, 'OUTDOOR_PHOTO_INVALID'])
        for (const id of photoTargets) {
          const hit = await fx.call(actor, 'POST', '/api/attendance/punch', { body: buildBody(id), headers: spoof })
          expect.soft(shape(hit), `${label} ${actor} ref ${id}`).toEqual(shape(miss))
        }
        const after = (await fx.db.query('SELECT count(*)::int AS n FROM attendance_requests WHERE user_id = $1 AND org_id = $2', [fx.users[actor], fx.orgs.b])).rows[0].n
        expect.soft(after, `${label} ${actor} inserted row`).toBe(before)
      }
    }

    await checkPunchVariants('requirePhoto=true', false)
    await checkPunchVariants('requirePhoto=true+opId', true)

    mode.strict = false
    const optSet = await fx.call('aAdmin', 'PUT', '/api/attendance/settings', {
      body: {
        geoFence: { lat: 31.2304, lng: 121.4737, radiusMeters: 100 },
        punchPolicy: { outdoor: { requireApproval: true, requireNote: false, requirePhoto: false, approvalFlowId: '' } },
      },
    })
    expect(optSet.status, optSet.text).toBeLessThan(300)
    plugin.resetAttendanceSettingsCacheForTests?.()
    mode.strict = true
    try {
      await checkPunchVariants('requirePhoto=false', false)
    } finally {
      mode.strict = false
      await fx.call('aAdmin', 'PUT', '/api/attendance/settings', {
        body: {
          geoFence: { lat: 31.2304, lng: 121.4737, radiusMeters: 100 },
          punchPolicy: { outdoor: { requireApproval: true, requireNote: false, requirePhoto: true, approvalFlowId: '' } },
        },
      })
      plugin.resetAttendanceSettingsCacheForTests?.()
      mode.strict = true
    }

    // Approval read / history must not disclose org A outdoor punch photoFileId.
    for (const actor of ['bMember', 'bAdmin'] as const) {
      const miss = await fx.call(actor, 'GET', `/api/approvals/apv_${randomUUID()}`)
      const hit = await fx.call(actor, 'GET', `/api/approvals/${aOutdoorApprovalId}`)
      expect.soft(miss.status).toBe(404)
      expect.soft(shape(hit), `${actor} approval detail`).toEqual(shape(miss))
      expect.soft(hit.text).not.toContain(photoA)

      const hMiss = await fx.call(actor, 'GET', `/api/approvals/apv_${randomUUID()}/history`)
      const hHit = await fx.call(actor, 'GET', `/api/approvals/${aOutdoorApprovalId}/history`)
      expect.soft(shape(hHit), `${actor} approval history`).toEqual(shape(hMiss))
      expect.soft(hHit.text).not.toContain(photoA)
    }
  })

  it('H12-3: backfillFileOrgs must not assign an org A outdoor punch photo to uploader home org B', async () => {
    const legacyPhotoId = await upload('bMember', PNG, 'legacy-outdoor.png', 'image/png')
    await fx.db.query('UPDATE files SET org_id = NULL WHERE id = $1', [legacyPhotoId])
    await fx.db.query(
      `INSERT INTO attendance_requests
         (id, user_id, org_id, work_date, request_type, requested_in_at, requested_out_at, reason, status, approval_instance_id, approval_workflow_key, metadata)
       VALUES ($1, $2, $3, '2026-12-30', 'outdoor_punch', now(), NULL, 'legacy outdoor', 'pending', NULL, 'attendance_approval_v1', $4::jsonb)`,
      [
        randomUUID(),
        fx.users.bMember,
        fx.orgs.a,
        JSON.stringify({
          outdoorPunch: {
            version: 1, eventType: 'check_in', occurredAt: new Date().toISOString(),
            workDate: '2026-12-30', timezone: 'UTC', source: 'mobile', photoFileId: legacyPhotoId,
          },
        }),
      ],
    )
    await backfillFileOrgs(fx.db, { apply: true })
    const assigned = (await fx.db.query('SELECT org_id FROM files WHERE id = $1', [legacyPhotoId])).rows[0]?.org_id ?? null
    const bDl = await fx.call('bAdmin', 'GET', `/api/files/${legacyPhotoId}/download`)
    const aDl = await fx.call('aAdmin', 'GET', `/api/files/${legacyPhotoId}/download`)
    expect(assigned, `bAdmin=${bDl.status} aAdmin=${aDl.status}`).not.toBe(fx.orgs.b)
    expect(bDl.status).toBe(404)
  })

  it('H12-4: isolates multitable_attachments and approval_attachments across orgs with matching error shapes', async () => {
    const aSheet = fx.objects.a.ids.sheet!
    const bSheet = fx.objects.b.ids.sheet!
    const aField = await fx.call('aMember', 'POST', '/api/multitable/fields', {
      body: { sheetId: aSheet, name: 'H12-att-a', type: 'attachment' },
    })
    expect(aField.status, aField.text).toBe(200)
    const aAttFieldId = aField.data.data.field.id as string
    const bField = await fx.call('bMember', 'POST', '/api/multitable/fields', {
      body: { sheetId: bSheet, name: 'H12-att-b', type: 'attachment' },
    })
    expect(bField.status, bField.text).toBe(200)
    const bAttFieldId = bField.data.data.field.id as string

    const form = new FormData()
    form.append('sheetId', aSheet)
    form.append('recordId', fx.objects.a.ids.record!)
    form.append('fieldId', aAttFieldId)
    form.append('file', new Blob(['mt-secret-a'], { type: 'text/plain' }), 'mt-a.txt')
    const uploaded = await fx.call('aMember', 'POST', '/api/multitable/attachments', { body: form })
    expect(uploaded.status, uploaded.text).toBe(201)
    const attA = uploaded.data.data.attachment.id as string

    const normalizeId = (text: string, id: string) => text.replaceAll(id, '<ID>')
    for (const actor of ['bMember', 'bAdmin'] as const) {
      const missId = `att_${randomUUID()}`
      const getMiss = await fx.call(actor, 'GET', `/api/multitable/attachments/${missId}`)
      const getHit = await fx.call(actor, 'GET', `/api/multitable/attachments/${attA}`)
      expect.soft(getMiss.status).toBe(404)
      expect.soft({ status: getHit.status, code: getHit.code, text: normalizeId(getHit.text, attA) })
        .toEqual({ status: getMiss.status, code: getMiss.code, text: normalizeId(getMiss.text, missId) })

      const thumbHit = await fx.call(actor, 'GET', `/api/multitable/attachments/${attA}?thumbnail=true`)
      expect.soft(thumbHit.status).toBe(404)

      const delMiss = await fx.call(actor, 'DELETE', `/api/multitable/attachments/${missId}`)
      const delHit = await fx.call(actor, 'DELETE', `/api/multitable/attachments/${attA}`)
      expect.soft({ status: delHit.status, code: delHit.code, text: normalizeId(delHit.text, attA) })
        .toEqual({ status: delMiss.status, code: delMiss.code, text: normalizeId(delMiss.text, missId) })

      // Cross-org upload & sheet copy targeting org A sheet.
      const missSheet = `sheet_${randomUUID()}`
      const copyMiss = await fx.call(actor, 'POST', `/api/multitable/sheets/${missSheet}/copy`, {
        body: { withData: true, permissionMode: 'inherit' },
      })
      const copyHit = await fx.call(actor, 'POST', `/api/multitable/sheets/${aSheet}/copy`, {
        body: { withData: true, permissionMode: 'inherit' },
      })
      expect.soft(copyMiss.status).toBe(404)
      expect.soft({ status: copyHit.status, code: copyHit.code, text: normalizeId(copyHit.text, aSheet) })
        .toEqual({ status: copyMiss.status, code: copyMiss.code, text: normalizeId(copyMiss.text, missSheet) })
    }

    // Referencing org A attachment or file id inside org B record create/patch.
    const refMiss = `att_${randomUUID()}`
    const createMiss = await fx.call('bMember', 'POST', '/api/multitable/records', {
      body: { sheetId: bSheet, data: { [bAttFieldId]: [refMiss] } },
    })
    for (const badId of [attA, fileA]) {
      const createHit = await fx.call('bMember', 'POST', '/api/multitable/records', {
        body: { sheetId: bSheet, data: { [bAttFieldId]: [badId] } },
      })
      expect.soft(createHit.status).toBe(createMiss.status)
      expect.soft(normalizeId(createHit.text, badId)).toBe(normalizeId(createMiss.text, refMiss))

      const patchMiss = await fx.call('bMember', 'PATCH', `/api/univer-meta/records/${fx.objects.b.ids.record}`, {
        body: { data: { [bAttFieldId]: [refMiss] } },
      })
      const patchHit = await fx.call('bMember', 'PATCH', `/api/univer-meta/records/${fx.objects.b.ids.record}`, {
        body: { data: { [bAttFieldId]: [badId] } },
      })
      expect.soft(patchHit.status).toBe(patchMiss.status)
      expect.soft(normalizeId(patchHit.text, badId)).toBe(normalizeId(patchMiss.text, refMiss))
    }
    expect((await fx.call('aMember', 'GET', `/api/multitable/attachments/${attA}`)).text).toBe('mt-secret-a')

    // Approval attachments (form_field & process).
    const aFormAtt = `att_${randomUUID()}`
    const aProcAtt = `att_${randomUUID()}`
    await fx.db.query(
      `INSERT INTO approval_attachments (id, org_id, uploader_id, field_id, storage_key, file_name, mime_type, size_bytes, bind_kind, staged_instance_id, status)
       VALUES
         ($1, $3, $4, 'reason', $1, 'form-a.txt', 'text/plain', 10, 'form_field', NULL, 'unbound'),
         ($2, $3, $4, NULL, $2, 'proc-a.txt', 'text/plain', 10, 'process', $5, 'unbound')`,
      [aFormAtt, aProcAtt, fx.orgs.a, fx.users.aMember, fx.objects.a.ids.approval],
    )
    for (const actor of ['bMember', 'bAdmin'] as const) {
      for (const attId of [aFormAtt, aProcAtt]) {
        const missId = `att_${randomUUID()}`
        const dlMiss = await fx.call(actor, 'GET', `/api/approval/attachments/${missId}/download`)
        const dlHit = await fx.call(actor, 'GET', `/api/approval/attachments/${attId}/download`)
        expect.soft(dlMiss.status).toBe(404)
        expect.soft(shape(dlHit), `${actor} apv dl ${attId}`).toEqual(shape(dlMiss))

        const delMiss = await fx.call(actor, 'DELETE', `/api/approval/attachments/${missId}`)
        const delHit = await fx.call(actor, 'DELETE', `/api/approval/attachments/${attId}`)
        expect.soft(delMiss.status).toBe(404)
        expect.soft(shape(delHit), `${actor} apv del ${attId}`).toEqual(shape(delMiss))

        const refDraftMiss = await fx.call(actor, 'POST', '/api/approval/attachments/refs', { body: { ids: [missId] } })
        const refDraftHit = await fx.call(actor, 'POST', '/api/approval/attachments/refs', { body: { ids: [attId] } })
        expect.soft(normalizeId(refDraftHit.text, attId)).toBe(normalizeId(refDraftMiss.text, missId))

        const refInstMiss = await fx.call(actor, 'POST', '/api/approval/attachments/refs', {
          body: { instanceId: fx.objects.a.ids.approval, ids: [missId] },
        })
        const refInstHit = await fx.call(actor, 'POST', '/api/approval/attachments/refs', {
          body: { instanceId: fx.objects.a.ids.approval, ids: [attId] },
        })
        expect.soft(shape(refInstHit)).toEqual(shape(refInstMiss))
      }
      const procForm = new FormData()
      procForm.append('stagedInstanceId', fx.objects.a.ids.approval!)
      procForm.append('file', new Blob(['x'], { type: 'text/plain' }), 'p.txt')
      const procUpload = await fx.call(actor, 'POST', '/api/approval/attachments/process', { body: procForm })
      expect.soft(procUpload.status).toBe(403)
    }

    const missBind = `att_${randomUUID()}`
    const cmtMiss = await fx.call('bAdmin', 'POST', `/api/approvals/${fx.objects.b.ids.approval}/actions`, {
      body: { action: 'comment', comment: 'probe', attachmentIds: [missBind] },
    })
    const cmtHit = await fx.call('bAdmin', 'POST', `/api/approvals/${fx.objects.b.ids.approval}/actions`, {
      body: { action: 'comment', comment: 'probe', attachmentIds: [aProcAtt] },
    })
    expect.soft(cmtMiss.status).toBe(400)
    expect.soft(shape(cmtHit)).toEqual(shape(cmtMiss))
    expect((await fx.db.query('SELECT status FROM approval_attachments WHERE id = $1', [aProcAtt])).rows).toEqual([{ status: 'unbound' }])
  })

  it('H12-5: blocks cross-org reads and parameter-spoofing bypasses on /api/audit-logs and /api/admin/audit-activity', async () => {
    const profile = await fx.call('aAdmin', 'GET', '/api/admin/org-profile')
    const newName = `h12-prof-${randomUUID().slice(0, 8)}`
    const updated = await fx.call('aAdmin', 'PUT', '/api/admin/org-profile', {
      body: { name: newName, shortName: null, expectedVersion: profile.data.data.version },
    })
    expect(updated.status, updated.text).toBe(200)

    const copied = await fx.call('aMember', 'POST', `/api/multitable/sheets/${fx.objects.a.ids.sheet}/copy/dry-run`, {
      body: { withData: false, permissionMode: 'inherit' },
    })
    expect(copied.status, copied.text).toBe(200)

    const copyMarker = `h12-op-a-${randomUUID().slice(0, 8)}`
    await fx.db.query(
      `INSERT INTO operation_audit_logs (actor_id, action, resource_type, resource_id, org_attribution, org_id)
       VALUES ($1, 'h12-probe', 'meta_sheet', $2, 'org', $3)`,
      [fx.users.aAdmin, copyMarker, fx.orgs.a],
    )

    const spoof = { 'x-tenant-id': fx.orgs.a }
    for (const actor of ['bMember', 'bAdmin'] as const) {
      for (const query of [
        `?orgId=${fx.orgs.a}&actorId=${fx.users.aAdmin}`,
        `?orgId=${fx.orgs.a}&resourceId=${copyMarker}`,
        `?orgAttribution=org&resourceId=${copyMarker}`,
        `?orgAttribution[]=platform&resourceId=${copyMarker}`,
      ]) {
        for (const fmt of ['', '&format=csv', '&format=ndjson']) {
          const reply = await fx.call(actor, 'GET', `/api/audit-logs${query}${fmt}`, { headers: spoof })
          expect.soft(reply.status, `${actor} ${query}${fmt}`).toBe(200)
          expect.soft(reply.text, `${actor} ${query}${fmt}`).not.toContain(copyMarker)
        }
      }
      if (actor === 'bMember') {
        expect.soft((await fx.call(actor, 'GET', '/api/audit-logs?orgAttribution=platform', { headers: spoof })).status).toBe(403)
        expect.soft((await fx.call(actor, 'GET', '/api/audit-logs?orgAttribution=legacy', { headers: spoof })).status).toBe(403)
      } else {
        for (const route of ['/api/admin/audit-activity', '/api/admin/audit-activity/export.csv']) {
          const reply = await fx.call(actor, 'GET', `${route}?q=${fx.orgs.a}&orgId=${fx.orgs.a}`, { headers: spoof })
          expect.soft(reply.status).toBe(200)
          expect.soft(reply.text).not.toContain(newName)
        }
      }
    }
  })

  it('H12-6a: attendance redelivery audit must not stamp org A delivery under session org B or break json:operation_audit_logs.meta', async () => {
    const inserted = await fx.db.query(
      `INSERT INTO attendance_notification_deliveries
         (org_id, source_type, source_key, recipient_user_id, recipient_role, channel, status, next_attempt_at)
       VALUES ($1, 'reminder', $2, $3, 'employee', 'dingtalk_work_notification', 'sent', now())
       RETURNING id::text`,
      [fx.orgs.a, `h12-redeliver-${randomUUID()}`, fx.users.aMember],
    )
    const deliveryId = inserted.rows[0].id as string
    const reply = await fx.call('bAdmin', 'POST', `/api/attendance-admin/notification-deliveries/${deliveryId}/redeliver`)
    expect(reply.status, reply.text).toBe(200)

    await vi.waitFor(async () => {
      const found = await fx.db.query(`SELECT org_id, org_attribution FROM operation_audit_logs WHERE resource_id = $1`, [deliveryId])
      expect(found.rows.length).toBeGreaterThanOrEqual(1)
    }, { timeout: 5_000 })

    const bView = await fx.call('bMember', 'GET', `/api/audit-logs?resourceId=${deliveryId}`)
    expect(bView.status).toBe(200)
    expect.soft(bView.text, 'bMember read org A redelivery audit via /api/audit-logs').not.toContain(deliveryId)

    const catalog = await readScanCatalog(fx.db)
    const check = HARD_RULE_SPEC.checks.find(entry => entry.id === 'json:operation_audit_logs.meta')
    expect(check).toBeTruthy()
    const scan = await runHardRuleCheck(fx.db, catalog, check!)
    expect.soft(scan.counts.violations, `hard-rule json:operation_audit_logs.meta reported ${JSON.stringify(scan)}`).toBe(0)
  })

  it('H12-6b: MX-08 platform user commands must not stamp audits on org A users under acting session org B', async () => {
    const rescrub = await fx.call('bAdmin', 'POST', '/api/admin/users/recycle/rescrub', {
      body: { userIds: [fx.users.aMember], confirmText: '重新清理' },
    })
    expect(rescrub.status, rescrub.text).toBe(200)
    const rescrubRows = (await fx.db.query(
      `SELECT org_id, org_attribution FROM audit_logs WHERE action = 'rescrub' AND resource_id = $1`,
      [fx.users.aMember],
    )).rows
    expect.soft(rescrubRows, 'rescrub on org A user stamped under org B').not.toContainEqual({
      org_id: fx.orgs.b, org_attribution: 'org',
    })

    const saved = process.env.DELEGATED_SCOPE_ACTIVATION_ENABLED
    process.env.DELEGATED_SCOPE_ACTIVATION_ENABLED = 'true'
    try {
      const scopes = await fx.call('bAdmin', 'GET', `/api/admin/role-delegation/users/${fx.users.delegate}/scopes`)
      expect(scopes.status, scopes.text).toBe(200)
      const current = scopes.data.data.scopeActivations.find((row: { namespace: string }) => row.namespace === 'stock-prep')
      const act = await fx.call('bAdmin', 'POST', `/api/admin/role-delegation/users/${fx.users.delegate}/scopes/activation`, {
        body: { namespace: 'stock-prep', enabled: false, expectedVersion: current.version },
      })
      expect(act.status, act.text).toBe(200)
    } finally {
      if (saved === undefined) delete process.env.DELEGATED_SCOPE_ACTIVATION_ENABLED
      else process.env.DELEGATED_SCOPE_ACTIVATION_ENABLED = saved
    }
    const activationRows = (await fx.db.query(
      `SELECT org_id, org_attribution FROM audit_logs WHERE resource_type = 'delegated-admin-activation' AND resource_id = $1`,
      [`${fx.users.delegate}:stock-prep`],
    )).rows
    expect.soft(activationRows, 'delegated-admin-activation on org A delegate stamped under org B').not.toContainEqual({
      org_id: fx.orgs.b, org_attribution: 'org',
    })
  })

  it('H12-6c: history-audit-log keeps org A baseId indistinguishable and must not leak legacy audit rows', async () => {
    const aBase = fx.objects.a.ids.base!
    const bBase = fx.objects.b.ids.base!
    for (const actor of ['bMember', 'bAdmin'] as const) {
      const miss = await fx.call(actor, 'GET', `/api/multitable/bases/base_${randomUUID()}/history-audit-log`)
      const hit = await fx.call(actor, 'GET', `/api/multitable/bases/${aBase}/history-audit-log`)
      expect.soft(miss.status).toBe(200)
      expect.soft(shape(hit), `${actor} history-audit-log oracle`).toEqual(shape(miss))
    }

    const legacyReason = `h12-legacy-secret-${randomUUID().slice(0, 8)}`
    await fx.db.query(
      `INSERT INTO operation_audit_logs (actor_id, actor_type, action, resource_type, resource_id, metadata, meta, org_id, org_attribution)
       VALUES ($1, 'user', 'history_field_audit_grant.issue', 'meta_history_audit_grant', $2, $3::jsonb, $3::jsonb, NULL, 'legacy')`,
      [fx.users.aAdmin, randomUUID(), JSON.stringify({ baseId: bBase, reason: legacyReason })],
    )
    expect((await fx.call('bMember', 'GET', `/api/audit-logs?resourceType=meta_history_audit_grant`)).text).not.toContain(legacyReason)
    expect((await fx.call('bMember', 'GET', `/api/audit-logs?orgAttribution=legacy`)).status).toBe(403)

    const hist = await fx.call('bMember', 'GET', `/api/multitable/bases/${bBase}/history-audit-log`)
    expect(hist.status, hist.text).toBe(200)
    expect(hist.text).not.toContain(legacyReason)
  })

  it('H12-6d: attendance-admin audit-logs must not expose org A attendance audit rows to org B attendance_admin (MX-09 / AOI gap)', async () => {
    await fx.db.query(`INSERT INTO permissions (code, name) VALUES ('attendance:admin', 'attendance:admin') ON CONFLICT DO NOTHING`)
    await fx.db.query(`INSERT INTO roles (id, name) VALUES ('attendance_admin', 'Attendance Admin') ON CONFLICT DO NOTHING`)
    await fx.db.query(`INSERT INTO role_permissions (role_id, permission_code) VALUES ('attendance_admin', 'attendance:admin') ON CONFLICT DO NOTHING`)
    await fx.db.query(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'attendance_admin') ON CONFLICT DO NOTHING`, [fx.users.bMember])
    try {
      const reqId = `h12-att-${randomUUID()}`
      await fx.call('aMember', 'POST', '/api/attendance/punch', { body: {}, headers: { 'x-request-id': reqId } })
      await vi.waitFor(async () => {
        const found = await fx.db.query(`SELECT 1 FROM operation_audit_logs WHERE request_id = $1 AND resource_type = 'attendance'`, [reqId])
        expect(found.rows.length).toBeGreaterThanOrEqual(1)
      }, { timeout: 5_000 })

      const list = await fx.call('bMember', 'GET', `/api/attendance-admin/audit-logs?actorId=${fx.users.aMember}`)
      expect(list.status, list.text).toBe(200)
      expect.soft(list.text, 'bMember attendance_admin read org A audit row').not.toContain(reqId)

      const csv = await fx.call('bMember', 'GET', `/api/attendance-admin/audit-logs/export.csv?actorId=${fx.users.aMember}`)
      expect(csv.status, csv.text).toBe(200)
      expect.soft(csv.text, 'bMember attendance_admin exported org A audit row').not.toContain(reqId)
    } finally {
      await fx.db.query(`DELETE FROM user_roles WHERE user_id = $1 AND role_id = 'attendance_admin'`, [fx.users.bMember])
    }
  })
})
