import type { Router } from 'express'
import { authenticate } from '../middleware/auth'
import { rbacGuard } from '../rbac/rbac'
import { reorderTaskListGroups, reorderUserTaskGroups } from '../services/task-group-order-records'
import { actorId, orgId, sendError } from './tasks-http'

export function registerTaskGroupOrderRoutes(router: Router): void {
  router.put('/api/task-lists/:id/groups/order', authenticate, rbacGuard('tasks', 'write'), async (req, res) => {
    try {
      const org = orgId(req)
      if (!org) {
        res.status(422).json({ error: { code: 'ORG_MISSING' } })
        return
      }
      res.json(await reorderTaskListGroups({
        orgId: org,
        actorId: actorId(req),
        listId: req.params.id,
        body: req.body,
      }))
    } catch (err) {
      sendError(res, err)
    }
  })

  router.put('/api/task-groups/order', authenticate, rbacGuard('tasks', 'write'), async (req, res) => {
    try {
      const org = orgId(req)
      if (!org) {
        res.status(422).json({ error: { code: 'ORG_MISSING' } })
        return
      }
      res.json(await reorderUserTaskGroups({ orgId: org, actorId: actorId(req), body: req.body }))
    } catch (err) {
      sendError(res, err)
    }
  })
}
