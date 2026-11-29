// Session access scoping: master/admin principals see everything, regular
// users only see sessions they own. Foreign sessions return 404 (never 403)
// so their existence is not leaked.
const prisma = require('./db')
const { HttpError } = require('./utils/helpers')

function isPrivileged(principal) {
  return !principal || principal.master || principal.admin
}

// WHERE clause restricting sessions to the principal's scope.
function sessionScope(principal, extra = {}) {
  if (isPrivileged(principal)) return extra
  if (!principal || !principal.user) throw new HttpError(401, 'Unauthorized')
  return { ...extra, userId: principal.user.id }
}

// Resolve a session by id or name within the principal's scope.
// If several legacy (unassigned) sessions share a name, the oldest wins.
async function findSessionOr404(principal, idOrName) {
  const row = await prisma.session.findFirst({
    where: sessionScope(principal, {
      OR: [{ id: idOrName }, { name: idOrName }],
    }),
    orderBy: { createdAt: 'asc' },
  })
  if (!row) throw new HttpError(404, 'Session not found')
  return row
}

// Verify an already-loaded row (store, order, broadcast...) belongs to the
// principal's scope via its session ownership.
async function assertOwnedByScope(principal, sessionId) {
  if (isPrivileged(principal)) return
  const session = await prisma.session.findUnique({
    where: { id: sessionId },
    select: { userId: true },
  })
  if (!session || session.userId !== principal.user.id) {
    throw new HttpError(404, 'Not found')
  }
}

module.exports = { isPrivileged, sessionScope, findSessionOr404, assertOwnedByScope }
