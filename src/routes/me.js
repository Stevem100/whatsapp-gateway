// Self-service account routes for per-user API keys:
// profile + balance, key management (create/list/revoke) and usage history.
const express = require('express')
const prisma = require('../db')
const config = require('../config')
const billing = require('../billing')
const { requireApiKey } = require('../apikey')
const { HttpError, ah } = require('../utils/helpers')

const router = express.Router()
router.use(requireApiKey)

// GET /api/me — who am I, what can I do, what's my balance.
router.get('/', ah(async (req, res) => {
  const p = req.principal
  if (p.master) {
    return res.json({
      account: { username: 'master (operator)', role: 'admin', billing: 'exempt' },
      costPerMessage: config.costPerMessage,
      note: 'You are using the master key: full access, never billed.',
    })
  }
  const user = await prisma.user.findUnique({ where: { id: p.user.id } })
  if (!user) throw new HttpError(401, 'Account no longer exists')
  const [keyCount, usageAgg] = await Promise.all([
    prisma.apiKey.count({ where: { userId: user.id, active: true } }),
    prisma.usageEvent.aggregate({
      where: { userId: user.id, createdAt: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) } },
      _sum: { quantity: true, cost: true },
    }),
  ])
  res.json({
    account: {
      id: user.id,
      username: user.username,
      role: user.role,
      credits: user.credits,
      active: user.active,
      dailyLimit: user.dailyLimit,
      note: user.note,
      createdAt: user.createdAt,
    },
    costPerMessage: config.costPerMessage,
    activeKeys: keyCount,
    usage24h: { recipients: usageAgg._sum.quantity || 0, creditsSpent: usageAgg._sum.cost || 0 },
  })
}))

// GET /api/me/usage?days=7 — metered usage + transaction ledger.
router.get('/usage', ah(async (req, res) => {
  const p = req.principal
  if (p.master) throw new HttpError(400, 'Usage history belongs to users; use GET /api/billing/summary with the master key')
  const days = Math.min(Math.max(parseInt(String(req.query.days || '7'), 10) || 7, 1), 90)
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000)
  const [events, byDay, txs] = await Promise.all([
    prisma.usageEvent.findMany({ where: { userId: p.user.id, createdAt: { gte: since } }, orderBy: { createdAt: 'desc' }, take: 200 }),
    prisma.usageEvent.groupBy({
      by: ['kind'],
      where: { userId: p.user.id, createdAt: { gte: since } },
      _count: { _all: true },
      _sum: { quantity: true, cost: true },
    }),
    prisma.creditTx.findMany({ where: { userId: p.user.id, createdAt: { gte: since } }, orderBy: { createdAt: 'desc' }, take: 200 }),
  ])
  res.json({
    days,
    totals: byDay.map((b) => ({ kind: b.kind, events: b._count._all, recipients: b._sum.quantity || 0, creditsSpent: b._sum.cost || 0 })),
    events,
    transactions: txs,
  })
}))

// GET /api/me/keys — my API keys (masked).
router.get('/keys', ah(async (req, res) => {
  const p = req.principal
  if (p.master) throw new HttpError(400, 'The master key is configured via the API_KEY environment variable, not stored in the database')
  const rows = await prisma.apiKey.findMany({ where: { userId: p.user.id }, orderBy: { createdAt: 'asc' } })
  res.json({ keys: rows.map(billing.serializeKey) })
}))

// POST /api/me/keys { name } — issue an extra key for my own account.
router.post('/keys', ah(async (req, res) => {
  const p = req.principal
  if (p.master) throw new HttpError(400, 'The master key is managed via the API_KEY environment variable')
  const { key, row } = await billing.issueKey(p.user.id, (req.body || {}).name)
  res.status(201).json({ apiKey: { id: row.id, name: row.name, key } }) // plaintext shown once
}))

// DELETE /api/me/keys/:keyId — revoke one of my keys.
router.delete('/keys/:keyId', ah(async (req, res) => {
  const p = req.principal
  if (p.master) throw new HttpError(400, 'The master key is managed via the API_KEY environment variable')
  const row = await prisma.apiKey.findUnique({ where: { id: req.params.keyId } })
  if (!row || row.userId !== p.user.id) throw new HttpError(404, 'Key not found')
  const activeCount = await prisma.apiKey.count({ where: { userId: p.user.id, active: true } })
  if (row.active && activeCount <= 1) {
    throw new HttpError(409, 'Cannot revoke the last active key — create a replacement first')
  }
  await prisma.apiKey.update({ where: { id: row.id }, data: { active: false } })
  res.json({ ok: true })
}))

module.exports = router
