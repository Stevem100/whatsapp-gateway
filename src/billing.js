// Multi-user billing: per-user credit balances, usage metering and the
// CreditTx ledger. Credits are whole integer units; the price per outbound
// recipient is COST_PER_MESSAGE (default 1). Master key and admin users are
// never billed unless BILL_ADMINS=true.
const crypto = require('crypto')
const prisma = require('./db')
const config = require('./config')

const KEY_PREFIX = 'wgk_'

class BillingError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

// New per-user API key: wgk_ + 48 hex chars (192 bits of entropy).
function generateKey() {
  return KEY_PREFIX + crypto.randomBytes(24).toString('hex')
}

function isUserKey(provided) {
  return typeof provided === 'string' && provided.startsWith(KEY_PREFIX)
}

// Issue a key for a user. Returns { key } (plaintext, shown once) + row.
async function issueKey(userId, name) {
  const count = await prisma.apiKey.count({ where: { userId, active: true } })
  if (count >= config.maxKeysPerUser) {
    throw new BillingError(409, `Key limit reached (${config.maxKeysPerUser} active keys per user)`)
  }
  const key = generateKey()
  const row = await prisma.apiKey.create({
    data: { userId, name: String(name || 'default').trim().slice(0, 64) || 'default', key },
  })
  return { key, row }
}

// Serialize a key for listing: never expose the full key, only a masked hint.
function serializeKey(row) {
  return {
    id: row.id,
    name: row.name,
    hint: row.key ? `${KEY_PREFIX}${row.key.slice(KEY_PREFIX.length, KEY_PREFIX.length + 6)}...` : null,
    active: row.active,
    lastUsedAt: row.lastUsedAt,
    createdAt: row.createdAt,
  }
}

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
    ...extras,
  }
}

// Is this principal billable? Master key (no user row) and admin users are
// exempt by default. Zero cost config disables billing entirely.
function isBillable(principal) {
  if (!principal || !principal.user) return false // master key
  if (config.costPerMessage === 0) return false
  if (!config.billAdmins && principal.user.role === 'admin') return false
  return true
}

// Atomic-ish debit: the conditional updateMany guarantees the balance never
// goes negative even under concurrent sends (SQLite single-writer anyway).
async function debitCredits(user, amount, reason, detail) {
  const cost = Math.max(0, Math.round(amount))
  if (cost <= 0) return null
  const res = await prisma.user.updateMany({
    where: { id: user.id, credits: { gte: cost } },
    data: { credits: { decrement: cost } },
  })
  if (res.count === 0) {
    const fresh = await prisma.user.findUnique({ where: { id: user.id }, select: { credits: true } })
    throw new BillingError(402, `Insufficient credits: need ${cost}, balance ${fresh ? fresh.credits : 0}`)
  }
  const updated = await prisma.user.findUnique({ where: { id: user.id }, select: { credits: true } })
  await prisma.creditTx.create({
    data: {
      userId: user.id,
      delta: -cost,
      reason,
      detail: detail || null,
      balanceAfter: updated.credits,
    },
  })
  return updated.credits
}

async function creditCredits(user, amount, reason, detail) {
  const delta = Math.round(amount)
  if (delta === 0) return null
  const updated = await prisma.user.update({
    where: { id: user.id },
    data: { credits: { increment: delta } },
  })
  await prisma.creditTx.create({
    data: {
      userId: user.id,
      delta,
      reason,
      detail: detail || null,
      balanceAfter: updated.credits,
    },
  })
  return updated.credits
}

// Charge N recipients for a single send. Throws 402 when out of credits.
// Daily limit (if set) is enforced on top of credits.
async function chargeSend(principal, session, recipients, detail) {
  if (!isBillable(principal)) return null
  const user = await prisma.user.findUnique({ where: { id: principal.user.id } })
  if (!user) return null
  if (!user.active) throw new BillingError(403, 'Account is disabled')
  await assertDailyLimit(user, recipients)
  return debitCredits(user, config.costPerMessage * recipients, 'send', detail || `session ${session ? session.name : ''}`)
}

async function assertDailyLimit(user, recipients) {
  if (!user.dailyLimit || user.dailyLimit <= 0) return
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000)
  const agg = await prisma.usageEvent.aggregate({
    where: { userId: user.id, createdAt: { gte: since } },
    _sum: { quantity: true },
  })
  const used = agg._sum.quantity || 0
  if (used + recipients > user.dailyLimit) {
    throw new BillingError(402, `Daily limit reached: ${used}/${user.dailyLimit} sends in the last 24h`)
  }
}

// Record a usage event after a successful send/broadcast.
async function recordUsage(principal, { sessionId, kind, quantity, cost }) {
  if (!isBillable(principal)) return
  await prisma.usageEvent.create({
    data: {
      userId: principal.user.id,
      sessionId: sessionId || null,
      kind: kind || 'send',
      quantity: quantity || 1,
      cost: cost || 0,
    },
  })
}

// Broadcast billing: pre-charge the estimate so a job cannot start unfunded,
// then refund every failed recipient when the job finishes.
async function chargeBroadcast(principal, session, recipientCount, broadcastId) {
  if (!isBillable(principal)) return null
  const user = await prisma.user.findUnique({ where: { id: principal.user.id } })
  if (!user) return null
  if (!user.active) throw new BillingError(403, 'Account is disabled')
  await assertDailyLimit(user, recipientCount)
  const cost = config.costPerMessage * recipientCount
  if (cost > 0) {
    await debitCredits(user, cost, 'broadcast', `broadcast ${broadcastId} (${recipientCount} targets)`)
    await recordUsage(principal, { sessionId: session.id, kind: 'broadcast', quantity: recipientCount, cost })
  }
  return cost
}

// Refund failed broadcast targets. Called by the worker with the job owner's
// userId (not a request principal — the job runs in the background).
async function refundBroadcastFailures(ownerUserId, broadcastId, failedCount) {
  if (!ownerUserId || failedCount <= 0 || config.costPerMessage === 0) return
  const user = await prisma.user.findUnique({ where: { id: ownerUserId } })
  if (!user) return
  if (!config.billAdmins && user.role === 'admin') return
  const refund = config.costPerMessage * failedCount
  await creditCredits(user, refund, 'refund_broadcast', `broadcast ${broadcastId} (${failedCount} failed targets)`)
}

module.exports = {
  KEY_PREFIX,
  BillingError,
  generateKey,
  isUserKey,
  issueKey,
  serializeKey,
  serializeUser,
  isBillable,
  chargeSend,
  chargeBroadcast,
  refundBroadcastFailures,
  recordUsage,
  debitCredits,
  creditCredits,
  costPerMessage: () => config.costPerMessage,
}
