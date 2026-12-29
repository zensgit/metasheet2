'use strict'

const OPERATOR_ID = 'u_operator'

/**
 * A port that records its calls and answers `answer` (a value, or a function of the input and the call number). An
 * answer that says nothing about hidden columns means the sheet has none.
 */
function sheetReadPort(answer) {
  const calls = []
  return {
    calls,
    async authorize(input) {
      calls.push({ ...input })
      const given = typeof answer === 'function' ? answer(input, calls.length) : answer
      return given && given.readableFieldIds && !('hiddenFieldIds' in given) ? { ...given, hiddenFieldIds: [] } : given
    },
  }
}

function withSheetReadPort(context, port) {
  return { ...context, services: { ...(context && context.services), multitableSheetReadAuthority: port } }
}

function withReadableTarget(createWriteSource, provisionedIds = []) {
  return (input) => {
    const targetObject = Object.keys(input.system.config.objects)[0]
    const object = input.system.config.objects[targetObject]
    const readableFieldIds = [
      ...provisionedIds,
      ...Object.values(object.fieldIdMap || {}),
      ...(object.keyFields || []),
      ...(object.fieldDetails || object.fields || []).map(field => field.id || field.name || field),
    ]
    return createWriteSource({
      operatorId: OPERATOR_ID,
      targetObject,
      targetFields: [],
      ...input,
      context: withSheetReadPort(input.context, sheetReadPort({ readableFieldIds })),
    })
  }
}

async function withElapsedTime(run) {
  const now = Date.now
  let time = now()
  Date.now = () => time
  try {
    return await run(ms => { time += ms })
  } finally {
    Date.now = now
  }
}

module.exports = { OPERATOR_ID, sheetReadPort, withSheetReadPort, withReadableTarget, withElapsedTime }
