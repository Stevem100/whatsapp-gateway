// One-shot migration tool: upgrades an existing gateway.db (v1.0 schema) to
// the v1.1 multi-user schema (User, ApiKey, CreditTx, UsageEvent, session
// ownership, broadcast ownership) WITHOUT touching existing data.
//
// Usage (on the server, inside the gateway folder):
//   node scripts/migrate-v11.js
//
// Safety: makes a timestamped file copy of the SQLite database first, is a
// no-op when the schema is already current, and verifies the result.
const fs = require('fs')
const path = require('path')

process.env.DATABASE_URL = 'file:' + path.join(__dirname, '..', 'db', 'gateway.db')

const { PrismaClient } = require('../generated/prisma')
const prisma = new PrismaClient()

const MIGRATION_SQL = `
ALTER TABLE "Broadcast" ADD COLUMN "userId" TEXT;
CREATE TABLE "User" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "username" TEXT NOT NULL,
    "role" TEXT NOT NULL DEFAULT 'user',
    "credits" INTEGER NOT NULL DEFAULT 0,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "dailyLimit" INTEGER NOT NULL DEFAULT 0,
    "note" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);
CREATE TABLE "ApiKey" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "name" TEXT NOT NULL DEFAULT 'default',
    "key" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "lastUsedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ApiKey_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE TABLE "CreditTx" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "delta" INTEGER NOT NULL,
    "reason" TEXT NOT NULL,
    "detail" TEXT,
    "balanceAfter" INTEGER NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "CreditTx_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE TABLE "UsageEvent" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "sessionId" TEXT,
    "kind" TEXT NOT NULL DEFAULT 'send',
    "quantity" INTEGER NOT NULL DEFAULT 1,
    "cost" INTEGER NOT NULL DEFAULT 0,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "UsageEvent_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_Session" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "userId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'disconnected',
    "qr" TEXT,
    "qrGeneratedAt" DATETIME,
    "botEnabled" BOOLEAN NOT NULL DEFAULT true,
    "webhookUrl" TEXT,
    "connectedJid" TEXT,
    "connectedPhone" TEXT,
    "lastConnectedAt" DATETIME,
    "creds" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "Session_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_Session" ("botEnabled", "connectedJid", "connectedPhone", "createdAt", "creds", "id", "lastConnectedAt", "name", "qr", "qrGeneratedAt", "status", "updatedAt", "webhookUrl") SELECT "botEnabled", "connectedJid", "connectedPhone", "createdAt", "creds", "id", "lastConnectedAt", "name", "qr", "qrGeneratedAt", "status", "updatedAt", "webhookUrl" FROM "Session";
DROP TABLE "Session";
ALTER TABLE "new_Session" RENAME TO "Session";
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;
CREATE INDEX "Session_userId_idx" ON "Session"("userId");
CREATE UNIQUE INDEX "Session_userId_name_key" ON "Session"("userId", "name");
CREATE UNIQUE INDEX "User_username_key" ON "User"("username");
CREATE INDEX "User_active_idx" ON "User"("active");
CREATE UNIQUE INDEX "ApiKey_key_key" ON "ApiKey"("key");
CREATE INDEX "ApiKey_userId_idx" ON "ApiKey"("userId");
CREATE INDEX "CreditTx_userId_createdAt_idx" ON "CreditTx"("userId", "createdAt");
CREATE INDEX "UsageEvent_userId_createdAt_idx" ON "UsageEvent"("userId", "createdAt");
`

async function tableExists(name) {
  const rows = await prisma.$queryRawUnsafe(
    `SELECT name FROM sqlite_master WHERE type='table' AND name=?`, name
  )
  return rows.length > 0
}

async function sessionHasUserId() {
  const cols = await prisma.$queryRawUnsafe(`PRAGMA table_info("Session")`)
  return cols.some((c) => c.name === 'userId')
}

async function main() {
  const dbPath = path.join(__dirname, '..', 'db', 'gateway.db')
  if (!fs.existsSync(dbPath)) {
    console.error('[migrate] db/gateway.db not found — run from the gateway folder')
    process.exit(1)
  }

  // 1. file-level backup
  const backup = dbPath + '.bak-' + new Date().toISOString().replace(/[:.]/g, '-')
  fs.copyFileSync(dbPath, backup)
  console.log(`[migrate] backup created: ${backup}`)

  // 2. idempotency check
  const [userTable, hasUserId] = await Promise.all([tableExists('User'), sessionHasUserId()])
  if (userTable && hasUserId) {
    console.log('[migrate] schema already current (User table + Session.userId exist) — nothing to do')
    await prisma.$disconnect()
    return
  }

  // 3. run statements sequentially (single-statement auto-commit; the backup
  //    above is the rollback path if something fails midway)
  const statements = MIGRATION_SQL.split(';').map((s) =>
    s.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n').trim()
  ).filter(Boolean)

  for (const stmt of statements) {
    await prisma.$executeRawUnsafe(stmt)
  }

  // 4. verify
  const checks = await prisma.$queryRawUnsafe(
    `SELECT name FROM sqlite_master WHERE type='table' AND name IN ('User','ApiKey','CreditTx','UsageEvent')`
  )
  const sessCols = await prisma.$queryRawUnsafe(`PRAGMA table_info("Session")`)
  const ok = checks.length === 4 && sessCols.some((c) => c.name === 'userId')
  const sessionCount = await prisma.$queryRawUnsafe(`SELECT COUNT(*) as n FROM "Session"`)
  if (!ok) {
    console.error('[migrate] VERIFICATION FAILED — restore the backup file listed above')
    process.exit(1)
  }
  console.log(`[migrate] OK: User, ApiKey, CreditTx, UsageEvent created; Session.userId added`)
  console.log(`[migrate] preserved ${sessionCount[0].n} session row(s) — restart the gateway now`)
  console.log('[migrate] on restart the operator admin account is seeded if no users exist')
  await prisma.$disconnect()
}

main().catch((err) => {
  console.error('[migrate] FAILED:', err.message)
  console.error('[migrate] restore the .bak-... backup file if the db is broken')
  process.exit(1)
})
