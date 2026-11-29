'use strict';
const fs = require('node:fs');
const path = require('node:path');

// Minimal .env loader (no dependencies). Real environment variables win.
const envFile = path.join(__dirname, '..', '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m || line.trim().startsWith('#')) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (process.env[m[1]] === undefined) process.env[m[1]] = v;
  }
}

const env = process.env;
const isProd = env.NODE_ENV === 'production';
// Render provides RENDER_EXTERNAL_URL automatically, so BASE_URL is optional there.
const baseUrl = (env.BASE_URL || env.RENDER_EXTERNAL_URL || `http://localhost:${env.PORT || 3000}`).replace(/\/$/, '');

const config = {
  isProd,
  port: Number(env.PORT || 3000),
  baseUrl,
  secureCookies: baseUrl.startsWith('https://'),
  dbPath: env.DATABASE_PATH || path.join(__dirname, '..', 'data', 'odts.sqlite'),
  sessionDays: Number(env.SESSION_DAYS || 30),
  meta: {
    appId: env.META_APP_ID || '',
    appSecret: env.META_APP_SECRET || '',
    organizationId: env.META_ORGANIZATION_ID || '',
    // Must exactly match the Login URI registered under Team > SSO in the Meta Horizon Developer Dashboard.
    redirectUri: env.META_REDIRECT_URI || `${baseUrl}/auth/meta/callback`,
    ssoUrl: 'https://auth.oculus.com/sso/',
    graphUrl: 'https://graph.oculus.com',
  },
  // Comma-separated Meta org-scoped IDs that are always the site owner.
  ownerMetaIds: (env.OWNER_META_IDS || '').split(',').map((s) => s.trim()).filter(Boolean),
  // Local-only login for development/testing. Refused in production no matter what.
  devLogin: !isProd && env.DEV_LOGIN === 'true',
  maxRoster: 6,
};

config.metaConfigured = Boolean(config.meta.appId && config.meta.appSecret && config.meta.organizationId);

module.exports = config;
