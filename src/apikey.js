// Authentication middleware — two principal types:
//   1. Master key  (env API_KEY, e.g. "wg-...")  → operator superuser, sees all.
//   2. User key    ("wgk_..." in ApiKey table)   → scoped to its owner's sessions.
// Keys are accepted via x-api-key header, Authorization: Bearer, or ?api_key=.
const crypto = require('crypto')
const prisma = require('./db')
const config = require('./config')
const billing = require('./billing')

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest()
  const hb = crypto.createHash('sha256').update(String(b)).digest()
  return crypto.timingSafeEqual(ha, hb)
}

function extractKey(req) {
  return (
    req.get('x-api-key') ||
    (String(req.get('authorization') || '').match(/^Bearer\s+(.+)$/i) || [])[1] ||
    req.query.api_key ||
    ''
  )
}

async function resolvePrincipal(provided) {
  if (!provided) return null
  // 1) master key (operator)
  if (safeEqual(provided, config.apiKey)) {
    return { master: true, admin: true, user: null }
  }
  // 2) per-user key
  if (billing.isUserKey(provided)) {
    const row = await prisma.apiKey.findUnique({
      where: { key: provided },
      include: { user: true },
    })
    if (!row || !row.active || !row.user || !row.user.active) return null
    // fire-and-forget last-used stamp (does not block the request)
    prisma.apiKey
      .update({ where: { id: row.id }, data: { lastUsedAt: new Date() } })
      .catch(() => {})
    return {
      master: false,
      admin: row.user.role === 'admin',
      user: row.user,
      apiKeyId: row.id,
    }
  }
  return null
}

async function requireApiKey(req, res, next) {
  const provided = extractKey(req)
  try {
    const principal = await resolvePrincipal(provided)
    if (!principal) {
      return res.status(401).json({ error: 'Unauthorized: missing or invalid API key (x-api-key header or Bearer token)' })
    }
    req.principal = principal
    next()
  } catch (err) {
    next(err)
  }
}

async function requireAdmin(req, res, next) {
  requireApiKey(req, res, (err) => {
    if (err) return next(err)
    if (!req.principal || !req.principal.admin) {
      return res.status(403).json({ error: 'Forbidden: admin or master key required' })
    }
    next()
  })
}

module.exports = { requireApiKey, requireAdmin, extractKey, resolvePrincipal }
