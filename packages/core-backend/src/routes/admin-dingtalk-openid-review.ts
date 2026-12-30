import type { Request, Response } from 'express'
import { z } from 'zod'
import { readAuthenticatedSessionContext } from '../auth/security-action-proof'
import { openIdReviewEnabled } from '../auth/dingtalk-openid-review'
import { reviewDingTalkOpenId } from '../auth/dingtalk-identity-repair'

const userId = z.string().min(1).max(128).regex(/^\S+$/)
const row = {
  email: z.string().email().max(254).optional(),
  openId: z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.+-]{4,254}$/),
}
const command = z.discriminatedUnion('mode', [
  z.object({ ...row, mode: z.literal('preview'), userId: userId.optional() }).strict(),
  z.object({
    ...row, mode: z.literal('confirm'), userId,
    confirm: z.enum(['fill', 'replace']), preview: z.string().min(1).max(2048),
  }).strict(),
]).refine(input => Boolean(input.userId || input.email))

export async function handleOpenIdReview(req: Request, res: Response) {
  res.setHeader('Cache-Control', 'no-store')
  const refuse = (status: number, code: string) => res.status(status).json({ ok: false, error: { code } })
  if (!openIdReviewEnabled()) return refuse(404, 'NOT_FOUND')
  const session = readAuthenticatedSessionContext(req)
  if (!session?.orgId) return refuse(403, 'FORBIDDEN')
  const parsed = command.safeParse(req.body)
  if (!parsed.success) return refuse(422, 'OPENID_REVIEW_INVALID')
  try {
    const { email, userId, openId } = parsed.data
    const data = await reviewDingTalkOpenId(session.userId, session.orgId, session.sessionId,
      parsed.data.mode === 'preview' ? { mode: 'preview', email, userId, openId } : {
        mode: 'confirm', email, userId, openId, preview: parsed.data.preview, confirm: parsed.data.confirm,
      })
    return res.json({ ok: true, data })
  } catch (error) {
    const code = error instanceof Error ? error.message : ''
    if (code === 'REPAIR_OPERATOR_REQUIRED') return refuse(403, 'FORBIDDEN')
    if (code === 'REPAIR_IDENTITY_CONFLICT' || code === 'REPAIR_DIRECTORY_OWNER_CONFLICT') {
      return refuse(409, 'OPENID_REVIEW_CONFLICT')
    }
    if (code === 'REPAIR_TARGET_MISSING' || code === 'REPAIR_TARGET_NOT_ENABLED') {
      return refuse(409, 'OPENID_REVIEW_NOT_READY')
    }
    if (code.startsWith('REPAIR_')) return refuse(409, 'OPENID_REVIEW_REFUSED')
    return refuse(503, 'OPENID_REVIEW_UNAVAILABLE')
  }
}
