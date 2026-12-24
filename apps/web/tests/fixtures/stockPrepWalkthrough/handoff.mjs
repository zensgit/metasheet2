// One disposable handoff for the rows selected in the offline walkthrough.
// Permissions, correction targets and readiness come from the production pure rules.
export const handoffRoles = [
  { key: 'prep_entry', title: '发起人', handlerUserIds: ['备料员'] },
  { key: 'process', title: '工艺岗', handlerUserIds: ['工艺员'], editableFieldKeys: ['notes'] },
  { key: 'planning', title: '计划岗', handlerUserIds: ['计划员'], editableFieldKeys: ['demandDate', 'leadTimeDays'] },
]

const fields = {
  notes: { id: 'field-syn-notes', name: '备注', type: 'string' },
  demandDate: { id: 'field-syn-date', name: '需求日期', type: 'date' },
  leadTimeDays: { id: 'field-syn-lead', name: '提前周期(天)', type: 'number' },
}
const handlers = handoffRoles.slice(1)

function check(allowed, status = 403) {
  if (!allowed) throw Object.assign(new Error('无法办理本次演示交接'), { status })
}

function validCell(field, value) {
  if (value === null) return true
  if (field.type === 'number') return Number.isFinite(value)
  if (typeof value !== 'string' || value.length > 32000) return false
  if (field.type !== 'date') return true
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const time = Date.parse(value + 'T00:00:00Z')
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value
}

export function createWalkHandoff({ projectNo, sheetId, batchId, materials }, rules) {
  const items = new Map()
  for (const material of materials.filter(row => !row.completed)) {
    check(material.id && !items.has(material.id), 400)
    items.set(material.id, {
      record_id: material.id, name: material.name, version: 1, recordVersion: 1,
      status: 'active', outcomes: {}, cells: {},
    })
  }
  check(items.size, 400)
  const rows = [...items.values()]
  const batch = {
    id: batchId, creator: handoffRoles[0].handlerUserIds[0], steps: handoffRoles,
    step_index: 1, status: 'open', version: 1,
  }
  const events = []
  const operations = new Map()
  const inbox = new Map()
  let notification
  const current = () => batch.steps[batch.step_index]
  const summary = () => ({ id: batchId, projectNo, stepKey: current().key, status: batch.status })

  function notice(step, recipients, message) {
    if (!recipients.length) return
    notification = { status: 'sent', stepKey: step.key }
    for (const recipient of recipients) inbox.set(recipient, message)
  }
  function log(actorId, stepKey, action, recordId = null, input = {}, changes = []) {
    events.push({
      actorId, stepKey, action, recordId, at: new Date().toISOString(),
      reason: input.reason ?? null, result: input.result ?? null, changes,
    })
  }
  log(batch.creator, handoffRoles[0].key, 'create')
  notice(current(), current().handlerUserIds, '收到备料员的交接，请核对物料并填写工艺备注。')

  function progress() {
    return {
      batchId,
      batchStatus: batch.status,
      stepKey: current().key,
      rows: rows.map(row => ({
        id: row.record_id,
        status: row.status,
        done: row.status === 'active' && handlers.every(step => !!row.outcomes[step.key]),
        notes: row.cells[fields.notes.id] ?? '',
        leadDays: row.cells[fields.leadTimeDays.id] ?? null,
        date: row.cells[fields.demandDate.id] ?? '',
      })),
    }
  }

  function client(roleKey) {
    const role = handoffRoles.find(item => item.key === roleKey)
    check(role)
    const actor = role.handlerUserIds[0]
    const rights = row => rules.rights(batch, row, actor, false, true, true, true)
    const corrections = row => rules.correctionSteps(batch, row, actor, false)
    const ready = () => current().handlerUserIds.includes(actor) && rules.readyToComplete(batch, rows)
    function detail() {
      return structuredClone({
        ...summary(), sheetId, version: batch.version, notification, canComplete: ready(),
        flows: { entry: null, completionCc: null }, canRetryEntryFlow: false, canRetryCompletionCc: false,
        rows: rows.map(row => {
          const permission = rights(row)
          const editFields = step => step.editableFieldKeys.map(key => ({
            ...fields[key], value: row.cells[fields[key].id] ?? null,
          }))
          return {
            recordId: row.record_id, displayName: row.name, status: row.status, missing: false,
            version: row.version, recordVersion: row.recordVersion, ...permission,
            editableFields: permission.canHandle ? editFields(current()) : [],
            correctableSteps: permission.canCorrect ? corrections(row).map(step => ({
              stepKey: step.key, editableFields: editFields(step),
            })) : [],
            steps: handlers.map(({ key }) => ({
              stepKey: key, status: row.outcomes[key]?.status ?? 'pending', result: row.outcomes[key]?.result ?? null,
            })),
            audit: events.filter(event => !event.recordId || event.recordId === row.record_id)
              .map(({ recordId: _recordId, ...event }) => ({
                ...event, changes: actor === batch.creator || event.stepKey === roleKey ? event.changes : [],
              })),
          }
        }),
      })
    }
    function write(sheet, id, operationId, argumentsForRetry, apply) {
      check(sheet === sheetId && id === batchId, 404)
      check(typeof operationId === 'string' && operationId.length, 400)
      const key = JSON.stringify([actor, ...argumentsForRetry])
      if (operations.has(operationId)) {
        check(operations.get(operationId) === key, 409)
      } else {
        apply()
        operations.set(operationId, key)
      }
      return detail()
    }
    return {
      async listStockPrepHandoffs(sheet) {
        check(sheet === sheetId, 404)
        return { available: true, canCreate: false, batches: [summary()] }
      },
      async getStockPrepHandoff(sheet, id) {
        check(sheet === sheetId && id === batchId, 404)
        return detail()
      },
      async updateStockPrepHandoffRow(sheet, id, recordId, input) {
        return write(sheet, id, input.operationId, ['row', recordId, input], () => {
          const row = items.get(recordId)
          check(row, 404)
          check(row.version === input.expectedVersion, 409)
          const { action, data, result, reason, targetStepKey } = input
          const permission = rights(row)
          check(({ save: permission.canHandle, skip: permission.canHandle, correct: permission.canCorrect,
            withdraw: permission.canWithdraw, void: permission.canVoid })[action] === true)
          check([reason, result].every(value => value === undefined ||
            (typeof value === 'string' && value.trim().length && value.length <= 2000)), 400)
          check(!['correct', 'void'].includes(action) || reason, 400)
          check(!targetStepKey || action === 'correct', 400)
          if (data) check(typeof data === 'object' && !Array.isArray(data) && Object.keys(data).length, 400)
          check(['correct', 'save'].includes(action) ? result || data : !result && !data, 400)
          const target = action === 'correct'
            ? corrections(row).find(step => step.key === targetStepKey) : current()
          check(target, 409)
          const changes = []
          if (data) {
            check(row.recordVersion === input.recordVersion, 409)
            for (const [fieldId, after] of Object.entries(data)) {
              const field = target.editableFieldKeys.map(key => fields[key]).find(field => field.id === fieldId)
              check(field)
              check(validCell(field, after), 422)
              changes.push({ fieldId, name: field.name, before: row.cells[fieldId] ?? null, after })
            }
            Object.assign(row.cells, data)
            row.recordVersion++
          }
          if (action === 'withdraw') row.status = 'withdrawn'
          else if (action === 'void') row.status = 'voided'
          else row.outcomes[target.key] = {
            status: action === 'skip' ? 'skipped' : 'saved',
            result: result ?? row.outcomes[target.key]?.result ?? null,
          }
          row.version++
          batch.version++
          log(actor, target.key, action, recordId, input, changes)
          if (['correct', 'withdraw', 'void'].includes(action)) {
            const recipients = handoffRoles.slice(0, batch.step_index + 1)
              .flatMap(step => step.handlerUserIds).filter(id => id !== actor)
            notice(target, recipients, actor + '更新了' + row.name + '，可展开办理记录核对。')
          }
        })
      },
      async completeStockPrepHandoff(sheet, id, operationId, version) {
        return write(sheet, id, operationId, ['complete', version], () => {
          check(current().handlerUserIds.includes(actor))
          check(batch.version === version && ready(), 409)
          log(actor, current().key, 'complete')
          const active = rows.filter(row => row.status === 'active')
          for (const row of active) row.version++
          if (active.length && handoffRoles[batch.step_index + 1]) {
            batch.step_index++
            notice(current(), current().handlerUserIds, '收到工艺岗的交接，请核对需求日期和提前周期。')
          } else batch.status = 'completed'
          batch.version++
        })
      },
    }
  }

  function status(roleKey) {
    const actor = handoffRoles.find(step => step.key === roleKey).handlerUserIds[0]
    const active = rows.filter(row => row.status === 'active')
    return {
      ...summary(), message: inbox.get(actor) ?? '', active: active.length,
      pending: active.filter(row => !row.outcomes[current().key]).length,
    }
  }
  return { client, progress, status }
}
