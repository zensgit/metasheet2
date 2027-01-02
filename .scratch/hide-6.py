# scratch only: hide-6.py <name>, run at the root of the checkout: takes back one part of the check of the people in conditional read rules
import sys
S = 'packages/core-backend/src/'
def edit(p, a, b):
    s = open(S + p).read(); assert s.count(a) == 1, (a, s.count(a)); open(S + p, 'w').write(s.replace(a, b))
R, V, C = 'routes/univer-meta.ts', 'multitable/config-restore.ts', 'multitable/copy-sheet-service.ts'
M = {
    'save-unasked': lambda: edit(R, '        await assertNamedValues(query, sheetId, rules, before.conditionalReadRules)\n', ''),
    'save-gone-refused': lambda: edit(R, 'assertNamedValues(query, sheetId, rules, before.conditionalReadRules)', 'assertNamedValues(query, sheetId, rules)'),
    'save-other-answer': lambda: edit(R, '''      return res.json({ ok: true, data: { rules } })
    } catch (err) {
      if (err instanceof CrossOrgReferenceError || err instanceof PrincipalNotInOrgError) return''', '''      return res.json({ ok: true, data: { rules } })
    } catch (err) {
      if (err instanceof CrossOrgReferenceError) return'''),
    'restore-unasked': lambda: edit(V, 'rev.sheet_id, rules, rules)', 'rev.sheet_id, [], rules)'),
    'restore-gone-refused': lambda: edit(V, 'rev.sheet_id, rules, rules)', 'rev.sheet_id, rules)'),
    'copy-unasked': lambda: edit(C, '  await assertNamedValues(query, plan.source.id, plan.rules, plan.rules)\n', ''),
    'copy-gone-refused': lambda: edit(C, 'assertNamedValues(query, plan.source.id, plan.rules, plan.rules)', 'assertNamedValues(query, plan.source.id, plan.rules)'),
}
for v in sys.argv[1:]: M[v]()
