require('dotenv').config()

const config = {
  port: parseInt(process.env.PORT || '3030', 10),
  // The gateway always uses its own SQLite file, ignoring any globally
  // exported DATABASE_URL. Override with GATEWAY_DATABASE_URL if needed.
  dbUrl: process.env.GATEWAY_DATABASE_URL || 'file:../db/gateway.db',
  apiKey: process.env.API_KEY || 'wg-dev-key-change-me',
  apiKeyHint: process.env.API_KEY_HINT || '',
  autoReconnect: (process.env.AUTO_RECONNECT || 'true').toLowerCase() === 'true',
  reconnectMaxAttempts: parseInt(process.env.RECONNECT_MAX_ATTEMPTS || '8', 10),
  reconnectDelayMs: parseInt(process.env.RECONNECT_DELAY_MS || '5000', 10),
  maxMediaBytes: parseInt(process.env.MAX_MEDIA_BYTES || String(25 * 1024 * 1024), 10),
  // ---- multi-user / billing ----
  // Master key (above) always exists and is the operator superuser.
  // Auto-seed an admin user on first boot when no user exists yet.
  adminUsername: process.env.ADMIN_USERNAME || 'admin',
  // Credits charged per outbound recipient. Master key and admin users are
  // never billed (set BILL_ADMINS=true to change that).
  costPerMessage: Math.max(0, parseInt(process.env.COST_PER_MESSAGE || '1', 10) || 0),
  billAdmins: (process.env.BILL_ADMINS || 'false').toLowerCase() === 'true',
  maxKeysPerUser: Math.max(1, parseInt(process.env.MAX_KEYS_PER_USER || '10', 10) || 1),
}

module.exports = config
