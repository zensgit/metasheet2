'use strict'

// Stand-ins for the host's sheet read authority (`context.services.multitableSheetReadAuthority`). Suites whose
// subject is not the read check use them with an operator who may read the whole sheet.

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

/** Wraps `createMetaSheetMultitableWriteSource`: an operator who may read the first configured object's sheet. */
function withReadableTarget(createWriteSource) {
  return (input) => createWriteSource({
    operatorId: OPERATOR_ID,
    targetObject: Object.keys(input.system.config.objects)[0],
    targetFields: [],
    ...input,
    context: withSheetReadPort(input.context, sheetReadPort({ readableFieldIds: [] })),
  })
}

module.exports = { OPERATOR_ID, sheetReadPort, withSheetReadPort, withReadableTarget }
