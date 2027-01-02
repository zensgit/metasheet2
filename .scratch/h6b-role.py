# scratch only: h6b-role.py <name>…, run at the root of the checkout: takes the organization out of a statement of MO-H6b
import sys
S = 'packages/core-backend/src/services/'
def edit(p, a, b):
    s = open(S + p).read(); assert s.count(a) == 1, (a, s.count(a)); open(S + p, 'w').write(s.replace(a, b))
L = 'approval-instance-org-loader.ts'
C = {
    'dispatch': lambda: edit('ApprovalProductService.ts',
        "AND published_definition_id IS NOT NULL${approvalInstanceOrgCondition(fenceOrgOf(access), 'approval_instances', params)}", 'AND published_definition_id IS NOT NULL'),
    'lock': lambda: edit(L, "${select}${approvalInstanceOrgCondition(org, 'approval_instances', params)}${lock}", '${select}${lock}'),
    'exists': lambda: edit(L, "WHERE id = $1${approvalInstanceOrgCondition(org, 'approval_instances', params)}`", 'WHERE id = $1`'),
}
for v in sys.argv[1:]: C[v]()
