const express = require('express')
const QRCode = require('qrcode')
const prisma = require('../db')
const sessionManager = require('../wa/sessionManager')
const { HttpError, ah } = require('../utils/helpers')
const { postWebhook, samplePayload } = require('../webhook/forwarder')
const { findSessionOr404, sessionScope, isPrivileged } = require('../access')

const router = express.Router()

function serialize(row, rt) {
  return {
    id: row.id,
    name: row.name,
    status: row.status,
    botEnabled: row.botEnabled,
    webhookUrl: row.webhookUrl,
    connectedJid: row.connectedJid,
    connectedPhone: row.connectedPhone,
    lastConnectedAt: row.lastConnectedAt,
    createdAt: row.createdAt,
    hasCredentials: !!row.creds,
    reconnectAttempt: rt ? rt.attempts : 0,
    qrAvailable: !!(rt && rt.qr),
    pairingAvailable: !!(rt && rt.pairingCode),
  }
}

const DEMO_RULES = [
  { matchType: 'exact', keyword: '!menu', reply: 'Available commands:\n- !menu -> show this menu\n- !ping -> check the bot is alive\n- say "hello" -> greeting', priority: 10 },
  { matchType: 'exact', keyword: '!ping', reply: 'pong', priority: 9 },
  { matchType: 'contains', keyword: 'hello', reply: 'Hi! This is an automated reply from your WhatsApp gateway bot.', priority: 1 },
]

async function seedDemoRules(sessionId) {
  const count = await prisma.botRule.count({ where: { sessionId } })
  if (count > 0) return
  await prisma.botRule.createMany({ data: DEMO_RULES.map((r) => ({ ...r, sessionId })) })
}

// Resolve a session by its id OR by its unique name (nicer for raw API/curl use).
// Scoped: regular users can only reach their own sessions (foreign ones 404).
async function findSessionOr404Scoped(idOrName, req) {
  return findSessionOr404(req.principal, idOrName)
}

// GET /api/sessions — master/admin see all sessions, users only their own.
router.get('/', ah(async (req, res) => {
  const rows = await prisma.session.findMany({
    where: sessionScope(req.principal),
    orderBy: { createdAt: 'asc' },
  })
  res.json({ sessions: rows.map((r) => serialize(r, sessionManager.getRuntime(r.id))) })
}))

// POST /api/sessions  { name }
// Created sessions belong to the caller's account (user keys). Master/admin
// keys create unassigned (operator) sessions unless ownerId is provided.
router.post('/', ah(async (req, res) => {
  const name = String((req.body && req.body.name) || '').trim()
  if (!name) throw new HttpError(400, 'Field "name" is required')
  if (name.length > 64) throw new HttpError(400, 'Name is too long (max 64 characters)')

  let ownerId = null
  if (!isPrivileged(req.principal)) {
    ownerId = req.principal.user.id
  } else if (req.body && req.body.ownerId) {
    // admin explicitly assigns the new session to a user
    const owner = await prisma.user.findUnique({ where: { id: String(req.body.ownerId) } })
    if (!owner) throw new HttpError(404, 'ownerId: user not found')
    ownerId = owner.id
  }

  const nameTaken = await prisma.session.findFirst({
    where: { userId: ownerId, name },
    select: { id: true },
  })
  if (nameTaken) {
    throw new HttpError(409, `A session named "${name}" already exists${ownerId ? ' for your account' : ''}`)
  }
  const row = await prisma.session.create({ data: { name, userId: ownerId } })
  await seedDemoRules(row.id)
  res.status(201).json({ session: serialize(row, sessionManager.getRuntime(row.id)) })
}))

// GET /api/sessions/:id
router.get('/:id', ah(async (req, res) => {
  const row = await findSessionOr404Scoped(req.params.id, req)
  const [messages, rules, chats] = await Promise.all([
    prisma.message.count({ where: { sessionId: row.id } }),
    prisma.botRule.count({ where: { sessionId: row.id } }),
    prisma.message.groupBy({ by: ['remoteJid'], where: { sessionId: row.id } }),
  ])
  res.json({
    session: serialize(row, sessionManager.getRuntime(row.id)),
    stats: { messages, rules, chats: chats.length },
  })
}))

// PATCH /api/sessions/:id  { userId } — admin/master: assign or unassign the
// session owner (userId null makes it an operator session). 403 for users.
router.patch('/:id', ah(async (req, res) => {
  if (req.principal && !req.principal.admin) {
    throw new HttpError(403, 'Forbidden: only the master/admin key can reassign sessions')
  }
  const row = await findSessionOr404Scoped(req.params.id, req)
  let userId = null
  if (req.body && req.body.userId) {
    const owner = await prisma.user.findUnique({ where: { id: String(req.body.userId) } })
    if (!owner) throw new HttpError(404, 'userId: user not found')
    userId = owner.id
  }
  const clash = await prisma.session.findFirst({
    where: { userId, name: row.name, id: { not: row.id } },
    select: { id: true },
  })
  if (clash) {
    throw new HttpError(409, `That account already owns a session named "${row.name}"`)
  }
  const updated = await prisma.session.update({ where: { id: row.id }, data: { userId } })
  res.json({ ok: true, session: serialize(updated, sessionManager.getRuntime(row.id)) })
}))

// POST /api/sessions/:id/connect
// Body: {} (QR flow) or { "phone": "254712345678" } (link with a pairing code
// instead of scanning — the code appears under GET /pairing-code). The phone
// must be the number that runs WhatsApp, international format, digits only.
router.post('/:id/connect', ah(async (req, res) => {
  const row = await findSessionOr404Scoped(req.params.id, req)
  const rawPhone = req.body ? req.body.phone : undefined

  if (rawPhone != null && rawPhone !== '') {
    if (row.creds) {
      throw new HttpError(400, 'This session already has WhatsApp credentials — POST /logout first to link a different phone.')
    }
    const phone = sessionManager.normalizePairPhone(rawPhone) // throws 400 on bad input
    sessionManager.getRuntime(row.id).attempts = 0
    await sessionManager.startSession(row.id, { phone })
    const pairing = sessionManager.getPairing(row.id)
    const updated = await findSessionOr404Scoped(row.id, req)
    return res.json({
      ok: true,
      session: serialize(updated, sessionManager.getRuntime(row.id)),
      pairing: {
        phone,
        pairingCode: pairing.pairingCode,
        note:
          'On the phone: WhatsApp → Settings → Linked devices → Link a device → "Link with phone number instead". Poll GET /api/sessions/:id/pairing-code until pairingCode arrives (usually a few seconds).',
      },
    })
  }

  sessionManager.getRuntime(row.id).attempts = 0
  await sessionManager.startSession(row.id)
  const updated = await findSessionOr404Scoped(row.id, req)
  res.json({ ok: true, session: serialize(updated, sessionManager.getRuntime(row.id)) })
}))

// POST /api/sessions/:id/disconnect
router.post('/:id/disconnect', ah(async (req, res) => {
  const row = await findSessionOr404Scoped(req.params.id, req)
  await sessionManager.stopSession(row.id)
  const updated = await findSessionOr404Scoped(row.id, req)
  res.json({ ok: true, session: serialize(updated, sessionManager.getRuntime(row.id)) })
}))

// POST /api/sessions/:id/logout  (clears WhatsApp credentials on this device)
router.post('/:id/logout', ah(async (req, res) => {
  const row = await findSessionOr404Scoped(req.params.id, req)
  await sessionManager.logoutSession(row.id)
  const updated = await findSessionOr404Scoped(row.id, req)
  res.json({ ok: true, session: serialize(updated, sessionManager.getRuntime(row.id)) })
}))

// DELETE /api/sessions/:id
router.delete('/:id', ah(async (req, res) => {
  const row = await findSessionOr404Scoped(req.params.id, req)
  await sessionManager.deleteSession(row.id)
  res.json({ ok: true })
}))

// GET /api/sessions/:id/qr
router.get('/:id/qr', ah(async (req, res) => {
  const row = await findSessionOr404Scoped(req.params.id, req)
  const rt = sessionManager.getRuntime(row.id)
  if (row.status !== 'qr' || !rt.qr) {
    return res.json({
      status: row.status,
      qr: null,
      message: row.status === 'connected'
        ? 'Already connected, no QR needed.'
        : 'No QR available. POST /connect first to request one.',
    })
  }
  let dataUrl = rt.qrDataUrl
  if (!dataUrl) {
    try {
      dataUrl = await QRCode.toDataURL(rt.qr, { width: 512, margin: 1 })
    } catch {
      dataUrl = null
    }
  }
  res.json({ status: 'qr', qr: dataUrl, raw: rt.qr, generatedAt: rt.qrAt, expiresInSec: 60 })
}))

// GET /api/sessions/:id/pairing-code — the 8-character code produced after
// POST /connect { phone }. Null until the first connection cycle issues it.
router.get('/:id/pairing-code', ah(async (req, res) => {
  const row = await findSessionOr404Scoped(req.params.id, req)
  const pairing = sessionManager.getPairing(row.id)
  if (row.status === 'connected') {
    return res.json({
      status: 'connected',
      phone: null,
      pairingCode: null,
      message: 'Already connected, no pairing code needed.',
    })
  }
  if (!pairing.phone) {
    return res.json({
      status: row.status,
      phone: null,
      pairingCode: null,
      message: 'No phone requested. POST /connect with { "phone": "254712345678" } first.',
    })
  }
  res.json({
    status: row.status,
    phone: pairing.phone,
    pairingCode: pairing.pairingCode,
    generatedAt: pairing.generatedAt,
    expiresInSec: 180,
    ...(pairing.pairingCode
      ? {}
      : { message: 'Code not issued yet — it appears a few seconds after the connection cycle starts.' }),
  })
}))

// PUT /api/sessions/:id/webhook  { url }  (null or "" clears it)
router.put('/:id/webhook', ah(async (req, res) => {
  const row = await findSessionOr404Scoped(req.params.id, req)
  let url = req.body ? req.body.url : undefined
  if (url === undefined) throw new HttpError(400, 'Field "url" is required (string or null)')
  url = url === null || url === '' ? null : String(url).trim()
  if (url && !/^https?:\/\//i.test(url)) {
    throw new HttpError(400, 'Webhook URL must start with http:// or https://')
  }
  const updated = await prisma.session.update({ where: { id: row.id }, data: { webhookUrl: url } })
  res.json({ ok: true, session: serialize(updated, sessionManager.getRuntime(row.id)) })
}))

// POST /api/sessions/:id/webhook/test
router.post('/:id/webhook/test', ah(async (req, res) => {
  const row = await findSessionOr404Scoped(req.params.id, req)
  if (!row.webhookUrl) throw new HttpError(400, 'No webhook URL configured on this session')
  try {
    const status = await postWebhook(row.webhookUrl, samplePayload())
    res.json({ ok: true, httpStatus: status, url: row.webhookUrl })
  } catch (err) {
    res.json({ ok: false, error: err.message, url: row.webhookUrl })
  }
}))

// PUT /api/sessions/:id/bot  { enabled }
router.put('/:id/bot', ah(async (req, res) => {
  const row = await findSessionOr404Scoped(req.params.id, req)
  const enabled = req.body ? req.body.enabled : undefined
  if (typeof enabled !== 'boolean') throw new HttpError(400, 'Field "enabled" must be true or false')
  const updated = await prisma.session.update({ where: { id: row.id }, data: { botEnabled: enabled } })
  res.json({ ok: true, session: serialize(updated, sessionManager.getRuntime(row.id)) })
}))

module.exports = router
