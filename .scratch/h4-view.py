# scratch only: h4-view.py <name>, run at the root of the checkout: one weakening of the product code of MO-H2 + MO-H4
import sys
v = sys.argv[1]
U = 'packages/core-backend/src/routes/univer-meta.ts'
W = 'packages/core-backend/src/multitable/field-reference-wall.ts'
def edit(p, a, b, at=None):
    s = open(p).read(); n = s.count(a)
    if at is None: assert n == 1, (a, n); s = s.replace(a, b)
    else:
        i = s.index(at); j = s.index(a, i); s = s[:j] + b + s[j + len(a):]
    open(p, 'w').write(s)
SKIP = "if (key === 'value' || key === 'publicForm') continue"
CODE = "return res.status(err.statusCode).json({ ok: false, error: { code: err.code, message: err.message } })"
C = {
    'sort-not-read': lambda: edit(W, SKIP, "if (key === 'value' || key === 'publicForm' || key === 'sortInfo') continue"),
    'group-not-read': lambda: edit(W, SKIP, "if (key === 'value' || key === 'publicForm' || key === 'groupInfo') continue"),
    'create-not-checked': lambda: edit(U, '        await assertConfigReferences(query, sheetId, view)\n', ''),
    'patch-not-checked': lambda: edit(U, '        await assertConfigReferences(query, sheetId, view, beforeView)\n', '', "router.patch('/views/:viewId'"),
    'refusal-other-code': lambda: edit(U, CODE, CODE.replace('code: err.code', "code: 'OTHER'"), 'function sendWriterFenceConflict'),
    'refusal-other-status': lambda: edit(U, CODE, CODE.replace('err.statusCode', '409'), 'function sendWriterFenceConflict'),
    'import-row': lambda: edit(U, 'failures.push({ rowIndex, message: error.message, code: error.code })', 'failures.push({ rowIndex: rowIndex + 1, message: error.message, code: error.code })'),
    'import-message': lambda: edit(U, 'failures.push({ rowIndex, message: error.message, code: error.code })', "failures.push({ rowIndex, message: 'Other', code: error.code })"),
    'import-count': lambda: edit(U, '            imported: createdRecordIds.length,', '            imported: built.records.length,'),
    'batch-record': lambda: edit(U, 'const failure = serializePatchFailure(recordId, err)', "const failure = serializePatchFailure('other', err)", 'if (parsed.data.partialSuccess === true) {'),
}
C[v]()
