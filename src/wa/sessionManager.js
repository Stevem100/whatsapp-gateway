// Multi-session WhatsApp connection manager.
// One Baileys socket per session, stored in memory; credentials/keys live in SQLite.
const makeWASocket = require('@whiskeysockets/baileys').default
const {
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  Browsers,
  DisconnectReason,
} = require('@whiskeysockets/baileys')
const QRCode = require('qrcode')
const pino = require('pino')

const prisma = require('../db')
const config = require('../config')
const { usePrismaAuthState } = require('./authState')
const { classifyMessage, jidToPhone, MESSAGE_STATUS_BY_CODE } = require('../utils/helpers')
const { runAutoReply } = require('../bot/autoReply')
const { runCommerceBot } = require('../bot/commerce')
const { forwardEvent } = require('../webhook/forwarder')

const baileysLogger = pino({ level: 'silent' })

// sessionId -> runtime { sock, qr, qrDataUrl, qrAt, attempts, reconnectTimer, starting,
//   pairPhone, pairingCode, pairingAt }
const runtimes = new Map()

function getRuntime(id) {
  if (!runtimes.has(id)) {
    runtimes.set(id, {
      sock: null,
      qr: null,
      qrDataUrl: null,
      qrAt: null,
      attempts: 0,
      reconnectTimer: null,
      starting: false,
      pairPhone: null,
      pairingCode: null,
      pairingAt: null,
    })
  }
  return runtimes.get(id)
}

// "phone link" helpers: pair a session by phone number instead of scanning QR.
// Baileys requestPairingCode() wants the international number, digits only.
function normalizePairPhone(raw) {
  const digits = String(raw == null ? '' : raw).replace(/\D/g, '')
  if (!/^\d{8,15}$/.test(digits) || digits.startsWith('0')) {
    const err = new Error(
      'phone must be the WhatsApp number in international format, e.g. 254712345678 (8-15 digits, no +, no leading 0)'
    )
    err.status = 400
    throw err
  }
  return digits
}

function formatPairingCode(raw) {
  const s = String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '')
  if (!s) return null
  return s.length > 4 ? `${s.slice(0, 4)}-${s.slice(4, 8)}` : s
}

function setRuntime(id, patch) {
  Object.assign(getRuntime(id), patch)
}

async function setSessionStatus(id, patch) {
  await prisma.session.update({ where: { id }, data: patch })
}

function getSessionRow(id) {
  return prisma.session.findUnique({ where: { id } })
}

async function clearAuthData(id) {
  await prisma.waKey.deleteMany({ where: { sessionId: id } })
  await prisma.session.update({ where: { id }, data: { creds: null } })
}

function detachSocket(rt) {
  if (rt.reconnectTimer) {
    clearTimeout(rt.reconnectTimer)
    rt.reconnectTimer = null
  }
  if (rt.sock) {
    try {
      rt.sock.ev.removeAllListeners()
      rt.sock.end(new Error('stopped by gateway'))
    } catch {
      /* socket already closed */
    }
    rt.sock = null
  }
}

// ---------------------------------------------------------------- start

async function startSession(id, opts = {}) {
  const session = await getSessionRow(id)
  if (!session) throw new Error(`Session ${id} not found`)
  const rt = getRuntime(id)
  if (rt.starting) return
  rt.starting = true
  try {
    detachSocket(rt)
    if (opts && opts.phone) rt.pairPhone = normalizePairPhone(opts.phone)
    setRuntime(id, { qr: null, qrDataUrl: null, qrAt: null, pairingCode: null, pairingAt: null, attempts: rt.attempts })
    await setSessionStatus(id, { status: 'connecting', qr: null, qrGeneratedAt: null })
    console.log(`[session ${session.name}] starting connection (attempt ${rt.attempts + 1})`)

    const { state, saveCreds } = await usePrismaAuthState(id, prisma, baileysLogger)

    let version
    try {
      ({ version } = await fetchLatestBaileysVersion())
    } catch {
      version = undefined // fall back to the baked-in version
    }

    const sock = makeWASocket({
      version,
      auth: state,
      logger: baileysLogger,
      printQRInTerminal: false,
      browser: Browsers.ubuntu('Chrome'),
      markOnlineOnConnect: true,
      syncFullHistory: false,
    })
    rt.sock = sock

    sock.ev.on('creds.update', () => {
      saveCreds().catch((err) => console.error(`[session ${session.name}] saveCreds failed: ${err.message}`))
    })

    sock.ev.on('connection.update', (update) => {
      handleConnectionUpdate(id, update).catch((err) =>
        console.error(`[session ${session.name}] connection.update error: ${err.message}`)
      )
    })

    sock.ev.on('messages.upsert', ({ messages, type }) => {
      if (type !== 'notify' || !Array.isArray(messages)) return
      for (const msg of messages) {
        handleIncomingMessage(id, msg).catch((err) =>
          console.error(`[session ${session.name}] message handling error: ${err.message}`)
        )
      }
    })

    sock.ev.on('messages.update', (updates) => {
      handleStatusUpdates(id, updates).catch((err) =>
        console.error(`[session ${session.name}] status update error: ${err.message}`)
      )
    })
  } finally {
    rt.starting = false
  }
}

// ------------------------------------------------------- event handlers

async function handleConnectionUpdate(id, update) {
  const rt = getRuntime(id)
  const { connection, lastDisconnect, qr } = update

  if (qr) {
    rt.qr = qr
    rt.qrAt = new Date()
    try {
      rt.qrDataUrl = await QRCode.toDataURL(qr, { width: 512, margin: 1 })
    } catch {
      rt.qrDataUrl = null
    }
    await setSessionStatus(id, { status: 'qr', qr, qrGeneratedAt: rt.qrAt })

    // Phone-number link: as soon as the first QR cycle proves the socket is
    // open and credentials are unregistered, ask WhatsApp for a pairing code
    // instead of waiting for a scan. The QR stays available as a fallback.
    if (
      rt.pairPhone &&
      rt.sock &&
      !rt.pairingCode &&
      rt.sock.authState &&
      rt.sock.authState.creds &&
      !rt.sock.authState.creds.registered
    ) {
      try {
        const raw = await rt.sock.requestPairingCode(rt.pairPhone)
        rt.pairingCode = formatPairingCode(raw)
        rt.pairingAt = new Date()
        console.log(`[session ${id}] pairing code for +${rt.pairPhone}: ${rt.pairingCode}`)
        await forwardEvent(await getSessionRow(id), 'connection.pairing_code', {
          phone: rt.pairPhone,
          code: rt.pairingCode,
          message:
            'Enter this code on the phone: WhatsApp → Settings → Linked devices → Link a device → Link with phone number instead',
        })
      } catch (err) {
        console.error(`[session ${id}] pairing code request failed: ${err.message}`)
      }
    }

    await forwardEvent(await getSessionRow(id), 'connection.qr', {
      message: 'QR code issued, scan it in the dashboard within ~60 seconds',
    })
    return
  }

  if (connection === 'connecting') {
    await setSessionStatus(id, { status: 'connecting' })
    return
  }

  if (connection === 'open') {
    rt.attempts = 0
    setRuntime(id, { qr: null, qrDataUrl: null, pairPhone: null, pairingCode: null, pairingAt: null })
    const jid = rt.sock && rt.sock.user ? rt.sock.user.id : null
    await setSessionStatus(id, {
      status: 'connected',
      qr: null,
      qrGeneratedAt: null,
      connectedJid: jid,
      connectedPhone: jidToPhone(jid),
      lastConnectedAt: new Date(),
    })
    console.log(`[session ${id}] connected as ${jid}`)
    await forwardEvent(await getSessionRow(id), 'connection.open', {
      jid,
      phone: jidToPhone(jid),
    })
    return
  }

  if (connection === 'close') {
    const statusCode = lastDisconnect && lastDisconnect.error && lastDisconnect.error.output
      ? lastDisconnect.error.output.statusCode
      : undefined

    if (statusCode === DisconnectReason.loggedOut) {
      await clearAuthData(id)
      await setSessionStatus(id, {
        status: 'logged_out',
        connectedJid: null,
        connectedPhone: null,
        qr: null,
        qrGeneratedAt: null,
      })
      console.log(`[session ${id}] logged out, credentials cleared`)
      await forwardEvent(await getSessionRow(id), 'connection.logged_out', {})
      return
    }

    const canRetry = config.autoReconnect && rt.attempts < config.reconnectMaxAttempts
    await forwardEvent(await getSessionRow(id), 'connection.closed', {
      statusCode,
      willRetry: canRetry,
    })

    if (canRetry) {
      rt.attempts += 1
      await setSessionStatus(id, { status: 'reconnecting' })
      if (rt.reconnectTimer) clearTimeout(rt.reconnectTimer)
      rt.reconnectTimer = setTimeout(() => {
        startSession(id).catch((err) =>
          console.error(`[session ${id}] reconnect failed: ${err.message}`)
        )
      }, config.reconnectDelayMs)
    } else {
      await setSessionStatus(id, { status: 'disconnected' })
      console.log(`[session ${id}] gave up reconnecting (${rt.attempts} attempts)`)
    }
  }
}

async function handleIncomingMessage(id, msg) {
  if (!msg || !msg.key || !msg.key.remoteJid) return
  const remoteJid = msg.key.remoteJid
  if (remoteJid.endsWith('@broadcast') || remoteJid.endsWith('@newsletter')) return
  if (msg.message && msg.message.protocolMessage) return

  const fromMe = !!msg.key.fromMe
  const cls = classifyMessage(msg.message)
  const tsSec = Number(msg.messageTimestamp) || Math.floor(Date.now() / 1000)
  const timestamp = new Date(tsSec * 1000)

  const data = {
    sessionId: id,
    waMessageId: msg.key.id || null,
    remoteJid,
    senderJid: msg.key.participant ? jidToPhone(msg.key.participant) : null,
    pushName: msg.pushName || null,
    fromMe,
    type: cls.type,
    body: cls.body,
    mediaMime: cls.mediaMime,
    status: fromMe ? 'sent' : 'received',
    timestamp,
  }

  let stored
  if (data.waMessageId) {
    stored = await prisma.message.upsert({
      where: { sessionId_waMessageId: { sessionId: id, waMessageId: data.waMessageId } },
      update: { status: data.status },
      create: data,
    })
  } else {
    stored = await prisma.message.create({ data })
  }

  const session = await getSessionRow(id)
  await forwardEvent(session, fromMe ? 'message.sent' : 'message.received', {
    id: stored.waMessageId,
    remoteJid,
    senderJid: stored.senderJid,
    pushName: stored.pushName,
    fromMe,
    type: stored.type,
    body: stored.body,
    mediaMime: stored.mediaMime,
    timestamp: stored.timestamp,
  })

  if (!fromMe && stored.type === 'text' && session) {
    // commerce bot first (catalog/cart/checkout when a store is bound to this session),
    // keyword rules act as the fallback
    let commerce = null
    try {
      commerce = await runCommerceBot(session, getRuntime(id).sock, {
        remoteJid,
        body: stored.body,
        pushName: stored.pushName,
      })
    } catch (err) {
      console.error(`[session ${id}] commerce bot error: ${err.message}`)
    }
    if (commerce) {
      await forwardEvent(session, 'bot.commerce', {
        remoteJid,
        action: commerce.action,
        reply: commerce.reply,
      })
    } else {
      const rule = await runAutoReply(session, getRuntime(id).sock, {
        remoteJid,
        fromMe,
        body: stored.body,
      })
      if (rule) {
        await forwardEvent(session, 'bot.autoreplied', {
          remoteJid,
          ruleId: rule.id,
          keyword: rule.keyword,
          reply: rule.reply,
        })
      }
    }
  }
}

async function handleStatusUpdates(id, updates) {
  if (!Array.isArray(updates)) return
  for (const u of updates) {
    if (!u || !u.key || !u.key.id) continue
    const status = MESSAGE_STATUS_BY_CODE[u.update && u.update.status]
    if (!status) continue
    await prisma.message.updateMany({
      where: { sessionId: id, waMessageId: u.key.id, fromMe: true },
      data: { status },
    })
  }
}

// ----------------------------------------------------------- stop / logout

async function stopSession(id) {
  const rt = getRuntime(id)
  detachSocket(rt)
  rt.attempts = 0
  setRuntime(id, { pairPhone: null, pairingCode: null, pairingAt: null })
  await setSessionStatus(id, { status: 'disconnected' })
  console.log(`[session ${id}] stopped`)
}

async function logoutSession(id) {
  const rt = getRuntime(id)
  if (rt.sock) {
    try {
      rt.sock.ev.removeAllListeners()
      await rt.sock.logout()
    } catch {
      /* already logged out or not connected */
    }
    detachSocket(rt)
  }
  await clearAuthData(id)
  setRuntime(id, { pairPhone: null, pairingCode: null, pairingAt: null })
  await setSessionStatus(id, {
    status: 'logged_out',
    connectedJid: null,
    connectedPhone: null,
    qr: null,
    qrGeneratedAt: null,
  })
  console.log(`[session ${id}] logged out`)
}

async function deleteSession(id) {
  await stopSession(id)
  await prisma.session.delete({ where: { id } }).catch(() => {})
  runtimes.delete(id)
}

// ----------------------------------------------------------- send helpers

function requireConnectedSocket(id) {
  const rt = getRuntime(id)
  if (!rt.sock) return null
  return rt.sock
}

async function storeOutgoing(sessionId, remoteJid, result, type, body, mediaMime) {
  const waMessageId = result && result.key ? result.key.id : null
  const data = {
    sessionId,
    remoteJid,
    waMessageId,
    senderJid: null,
    pushName: null,
    fromMe: true,
    type,
    body: body || null,
    mediaMime: mediaMime || null,
    status: 'sent',
    timestamp: new Date(),
  }
  let stored
  if (waMessageId) {
    stored = await prisma.message.upsert({
      where: { sessionId_waMessageId: { sessionId, waMessageId } },
      update: {},
      create: data,
    })
  } else {
    stored = await prisma.message.create({ data })
  }
  const session = await getSessionRow(sessionId)
  await forwardEvent(session, 'message.sent', {
    id: stored.waMessageId,
    remoteJid,
    fromMe: true,
    type: stored.type,
    body: stored.body,
    mediaMime: stored.mediaMime,
    timestamp: stored.timestamp,
  })
  return stored
}

async function sendMessage(id, jid, content, meta) {
  const sock = requireConnectedSocket(id)
  const session = await getSessionRow(id)
  if (!session) throw new Error('Session not found')
  if (!sock || session.status !== 'connected') {
    const err = new Error('Session is not connected. Connect it and scan the QR code first.')
    err.status = 409
    throw err
  }
  const result = await Promise.race([
    sock.sendMessage(jid, content),
    new Promise((_, reject) => setTimeout(() => reject(new Error('Send timed out after 60s')), 60000)),
  ])
  const stored = await storeOutgoing(id, jid, result, meta.type, meta.body, meta.mediaMime)
  return stored
}

// ------------------------------------------------------------------- groups

function requireSock(id) {
  const sock = requireConnectedSocket(id)
  if (!sock) {
    const err = new Error('Session is not connected. Connect it and scan the QR code first.')
    err.status = 409
    throw err
  }
  return sock
}

function groupJid(raw) {
  const s = String(raw || '').trim()
  if (s.endsWith('@g.us')) return s
  if (/^\d{10,}$/.test(s)) return `${s}@g.us` // numeric group id fallback is unusual, but harmless
  const err = new Error(`"${s}" is not a valid group JID (expected 120363…@g.us)`)
  err.status = 400
  throw err
}

async function listGroups(id) {
  const sock = requireSock(id)
  const meta = await sock.groupFetchAllParticipating()
  const list = Object.values(meta || {})
  return list.map((g) => ({
    id: g.id,
    subject: g.subject || '',
    subjectOwner: g.subjectOwner || null,
    participantsCount: Array.isArray(g.participants) ? g.participants.length : 0,
    createdAt: g.creation ? new Date(g.creation * 1000).toISOString() : null,
    description: g.desc || null,
  }))
}

async function getGroupMeta(id, rawJid) {
  const sock = requireSock(id)
  const jid = groupJid(rawJid)
  const g = await sock.groupMetadata(jid)
  return {
    id: g.id,
    subject: g.subject || '',
    subjectOwner: g.subjectOwner || null,
    description: g.desc || null,
    createdAt: g.creation ? new Date(g.creation * 1000).toISOString() : null,
    participants: (Array.isArray(g.participants) ? g.participants : []).map((p) => ({
      jid: p.id,
      phone: jidToPhone(p.id),
      admin: p.admin || null, // 'admin' | 'superadmin' | null
    })),
  }
}

function extractInviteCode(raw) {
  const s = String(raw || '').trim()
  const fromLink = /chat\.whatsapp\.com\/(?:invite\/)?([A-Za-z0-9_-]{10,})/.exec(s)
  const code = fromLink ? fromLink[1] : s
  if (!/^[A-Za-z0-9_-]{10,}$/.test(code)) {
    const err = new Error('Provide a group invite code or a full https://chat.whatsapp.com/… link')
    err.status = 400
    throw err
  }
  return code
}

async function joinGroup(id, rawCode) {
  const sock = requireSock(id)
  const code = extractInviteCode(rawCode)
  try {
    const result = await sock.groupAcceptInvite(code)
    return { joinedJid: result && typeof result === 'string' ? result : null, code }
  } catch (err) {
    const msg = err && err.message ? err.message : 'WhatsApp rejected the invite code'
    const wrapped = new Error(`Could not join group: ${msg}`)
    wrapped.status = 400
    throw wrapped
  }
}

async function leaveGroup(id, rawJid) {
  const sock = requireSock(id)
  const jid = groupJid(rawJid)
  try {
    await sock.groupLeave(jid)
    return { left: jid }
  } catch (err) {
    const wrapped = new Error(`Could not leave group: ${err.message}`)
    wrapped.status = 400
    throw wrapped
  }
}

async function groupInviteCode(id, rawJid) {
  const sock = requireSock(id)
  const jid = groupJid(rawJid)
  try {
    const code = await sock.groupInviteCode(jid)
    return { code, link: code ? `https://chat.whatsapp.com/${code}` : null }
  } catch (err) {
    const wrapped = new Error(`Could not fetch invite code (bot must be a group admin): ${err.message}`)
    wrapped.status = 400
    throw wrapped
  }
}

const PARTICIPANT_ACTIONS = ['add', 'remove', 'promote', 'demote']

async function updateGroupParticipants(id, rawJid, action, phones) {
  const sock = requireSock(id)
  const jid = groupJid(rawJid)
  if (!PARTICIPANT_ACTIONS.includes(action)) {
    const err = new Error(`action must be one of: ${PARTICIPANT_ACTIONS.join(', ')}`)
    err.status = 400
    throw err
  }
  if (!Array.isArray(phones) || !phones.length) {
    const err = new Error('participants must be a non-empty array of phone numbers')
    err.status = 400
    throw err
  }
  const jids = phones.map((p) => {
    const digits = String(p).replace(/\D/g, '')
    if (!digits || digits.length < 6) {
      const err = new Error(`"${p}" is not a valid phone number`)
      err.status = 400
      throw err
    }
    return `${digits}@s.whatsapp.net`
  })
  try {
    const result = await sock.groupParticipantsUpdate(jid, jids, action)
    return jids.map((jid2, idx) => ({
      phone: jidToPhone(jid2),
      status: (result && result[idx] && result[idx].status) || 'unknown',
    }))
  } catch (err) {
    const wrapped = new Error(`Could not update participants (bot must be a group admin): ${err.message}`)
    wrapped.status = 400
    throw wrapped
  }
}

// ------------------------------------------------------------------- boot

async function resumeSessions() {
  if (!config.autoReconnect) return
  const sessions = await prisma.session.findMany({ where: { creds: { not: null } } })
  for (const s of sessions) {
    console.log(`[boot] resuming session "${s.name}" (${s.id})`)
    getRuntime(s.id).attempts = 0
    startSession(s.id).catch((err) =>
      console.error(`[boot] resume of ${s.name} failed: ${err.message}`)
    )
  }
}

async function stopAllSessions() {
  for (const [id] of runtimes) {
    try {
      const rt = getRuntime(id)
      detachSocket(rt)
    } catch {
      /* ignore */
    }
  }
}

// Current phone-pairing state for a session (nulls when not pending).
function getPairing(id) {
  const rt = getRuntime(id)
  return {
    phone: rt.pairPhone || null,
    pairingCode: rt.pairingCode || null,
    generatedAt: rt.pairingAt || null,
  }
}

module.exports = {
  getRuntime,
  startSession,
  stopSession,
  logoutSession,
  deleteSession,
  resumeSessions,
  stopAllSessions,
  requireConnectedSocket,
  sendMessage,
  normalizePairPhone,
  getPairing,
  listGroups,
  getGroupMeta,
  joinGroup,
  leaveGroup,
  groupInviteCode,
  updateGroupParticipants,
}
