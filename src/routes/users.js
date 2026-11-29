// Admin-only user management + billing operations.
// Every route here requires the master key or an admin user key.
const express = require('express')
const prisma = require('../db')
const config = require('../config')
const billing = require('../billing')
const { requireAdmin } = require('../apikey')
const { HttpError, ah } = require('../utils/helpers')

const router = express.Router()
router.use(requireAdmin)

const USERNAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{2,31}$/

function serializeUser(row, extras = {}) {
  return {
    id: row.id,
    username: row.username,
    role: row.role,
    credits: row.credits,
    active: row.active,
    dailyLimit: row.dailyLimit,
    note: row.note || null,
    createdAt: row.createdAt,
    sessionCount: row._count ? row._count.sessions : undefined,
    keyCount: row._count ? row._count.apiKeys : undefined,
    ...extras,
  }
}

async function findUserOr404(id) {
  const row = await prisma.user.findUnique({ where: { id } })
  if (!row) throw new HttpError(404, 'User not found')
  return row
}

// GET /api/users — list all users with balances and counts.
router.get('/', ah(async (req, res) => {
  const rows = await prisma.user.findMany({
    orderBy: { createdAt: 'asc' },
    include: { _count: { select: { sessions: true, apiKeys: true } } },
  })
  res.json({ users: rows.map((r) => serializeUser(r)) })
}))

// POST /api/users { username, credits?, dailyLimit?, note?, role?, keyName? }
// Creates the user and issues the first API key (plaintext returned once).
router.post('/', ah(async (req, res) => {
  const body = req.body || {}
  const username = String(body.username || '').trim()
  if (!USERNAME_RE.test(username)) {
    throw new HttpError(400, 'username must be 3-32 chars: letters, digits, dot, underscore, dash (must start alphanumeric)')
  }
  const exists = await prisma.user.findUnique({ where: { username } })
  if (exists) throw new HttpError(409, `User "${username}" already exists`)
  const role = body.role === 'admin' ? 'admin' : 'user'
  const credits = Math.max(0, parseInt(String(body.credits || '0'), 10) || 0)
  const dailyLimit = Math.max(0, parseInt(String(body.dailyLimit || '0'), 10) || 0)
  const note = body.note ? String(body.note).slice(0, 255) : null

  const user = await prisma.user.create({
    data: { username, role, credits, dailyLimit, note },
  })
  if (credits > 0) {
    await prisma.creditTx.create({
      data: { userId: user.id, delta: credits, reason: 'admin_adjust', detail: 'initial balance', balanceAfter: credits },
    })
  }
  const { key, row } = await billing.issueKey(user.id, body.keyName || 'default')
  res.status(201).json({
    user: serializeUser(user, { sessionCount: 0, keyCount: 1 }),
    apiKey: { id: row.id, name: row.name, key }, // plaintext key: shown only here
  })
}))

// GET /api/users/:id — user detail + keys + recent transactions.
router.get('/:id', ah(async (req, res) => {
  const row = await findUserOr404(req.params.id)
  const [keys, txs] = await Promise.all([
    prisma.apiKey.findMany({ where: { userId: row.id }, orderBy: { createdAt: 'asc' } }),
    prisma.creditTx.findMany({ where: { userId: row.id }, orderBy: { createdAt: 'desc' }, take: 20 }),
  ])
  res.json({
    user: serializeUser(row),
    keys: keys.map(billing.serializeKey),
    transactions: txs,
  })
}))

// PATCH /api/users/:id { active?, role?, dailyLimit?, note? }
router.patch('/:id', ah(async (req, res) => {
  const row = await findUserOr404(req.params.id)
  const body = req.body || {}
  const data = {}
  if (body.active !== undefined) data.active = !!body.active
  if (body.role !== undefined) {
    if (!['user', 'admin'].includes(body.role)) throw new HttpError(400, 'role must be "user" or "admin"')
    data.role = body.role
  }
  if (body.dailyLimit !== undefined) {
    data.dailyLimit = Math.max(0, parseInt(String(body.dailyLimit), 10) || 0)
  }
  if (body.note !== undefined) data.note = body.note ? String(body.note).slice(0, 255) : null
  if (Object.keys(data).length === 0) throw new HttpError(400, 'Nothing to update: provide active, role, dailyLimit or note')
  const updated = await prisma.user.update({ where: { id: row.id }, data })
  res.json({ user: serializeUser(updated) })
}))

// POST /api/users/:id/topup { amount, reason? }  (negative amount debits)
router.post('/:id/topup', ah(async (req, res) => {
  const row = await findUserOr404(req.params.id)
  const amount = parseInt(String((req.body || {}).amount), 10)
  if (!Number.isFinite(amount) || amount === 0) {
    throw new HttpError(400, 'Field "amount" must be a non-zero integer (negative amounts debit)')
  }
  if (row.credits + amount < 0) {
    throw new HttpError(400, `Debit would make the balance negative (current: ${row.credits})`)
  }
  const balance = await billing.creditCredits(
    row, amount,
    amount > 0 ? 'topup' : 'admin_adjust',
    (req.body || {}).reason ? String((req.body || {}).reason).slice(0, 255) : 'manual adjustment'
  )
  res.json({ ok: true, credits: balance, chargedPerMessage: config.costPerMessage })
}))

// POST /api/users/:id/keys { name? } — issue an extra key for the user.
router.post('/:id/keys', ah(async (req, res) => {
  const row = await findUserOr404(req.params.id)
  const { key, row: keyRow } = await billing.issueKey(row.id, (req.body || {}).name)
  res.status(201).json({ apiKey: { id: keyRow.id, name: keyRow.name, key } }) // plaintext shown once
}))

// DELETE /api/users/:id/keys/:keyId — revoke one of the user's keys.
router.delete('/:id/keys/:keyId', ah(async (req, res) => {
  const row = await findUserOr404(req.params.id)
  const keyRow = await prisma.apiKey.findUnique({ where: { id: req.params.keyId } })
  if (!keyRow || keyRow.userId !== row.id) throw new HttpError(404, 'Key not found')
  await prisma.apiKey.update({ where: { id: keyRow.id }, data: { active: false } })
  res.json({ ok: true })
}))

module.exports = router
