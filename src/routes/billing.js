// Admin-only billing overview.
const express = require('express')
const prisma = require('../db')
const config = require('../config')
const billing = require('../billing')
const { requireAdmin } = require('../apikey')
const { ah } = require('../utils/helpers')

const router = express.Router()
router.use(requireAdmin)

// GET /api/billing/summary — fleet-wide credits, usage and recent ledger.
router.get('/summary', ah(async (req, res) => {
  const [users, totalCredits, usageAgg, txAgg, recent] = await Promise.all([
    prisma.user.findMany({ orderBy: { credits: 'desc' }, select: { id: true, username: true, credits: true, active: true, dailyLimit: true } }),
    prisma.user.aggregate({ _sum: { credits: true } }),
    prisma.usageEvent.aggregate({ _count: { _all: true }, _sum: { quantity: true, cost: true } }),
    prisma.creditTx.aggregate({ where: { delta: { gt: 0 } }, _sum: { delta: true } }),
    prisma.creditTx.findMany({ orderBy: { createdAt: 'desc' }, take: 25, include: { user: { select: { username: true } } } }),
  ])
  res.json({
    costPerMessage: config.costPerMessage,
    billAdmins: config.billAdmins,
    users: users.map((u) => ({ ...u, username: u.username })),
    totalCreditsOutstanding: totalCredits._sum.credits || 0,
    usage: {
      events: usageAgg._count._all || 0,
      recipients: usageAgg._sum.quantity || 0,
      creditsSpent: usageAgg._sum.cost || 0,
    },
    creditsToppedUpAllTime: txAgg._sum.delta || 0,
    recentTransactions: recent.map((t) => ({
      id: t.id,
      user: t.user ? t.user.username : t.userId,
      delta: t.delta,
      reason: t.reason,
      detail: t.detail,
      balanceAfter: t.balanceAfter,
      createdAt: t.createdAt,
    })),
  })
}))

module.exports = router
