'use strict';
const crypto = require('node:crypto');
const config = require('./config');
const db = require('./db');
const { HttpError, UserError } = require('./http');

const SESSION_COOKIE = 'odts_session';
const NONCE_COOKIE = 'odts_login';

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const token = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');
const now = () => new Date().toISOString();

// ---------- Sessions ----------

function createSession(userId) {
  const raw = token();
  const csrf = token(24);
  const expires = new Date(Date.now() + config.sessionDays * 864e5).toISOString();
  db.get().prepare('INSERT INTO sessions (id_hash, user_id, csrf, expires_at) VALUES (?,?,?,?)')
    .run(sha256(raw), userId, csrf, expires);
  return { raw, maxAge: config.sessionDays * 86400 };
}

function loadSession(raw) {
  if (!raw) return null;
  const row = db.get().prepare(`
    SELECT s.id_hash, s.csrf, s.expires_at, u.*
    FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.id_hash = ?`).get(sha256(raw));
  if (!row) return null;
  if (row.expires_at < now() || row.banned) {
    db.get().prepare('DELETE FROM sessions WHERE id_hash = ?').run(row.id_hash);
    return null;
  }
  const { id_hash, csrf, expires_at, ...user } = row;
  return { idHash: id_hash, csrf, user };
}

function destroySession(idHash) {
  db.get().prepare('DELETE FROM sessions WHERE id_hash = ?').run(idHash);
}

function purgeExpiredSessions() {
  db.get().prepare('DELETE FROM sessions WHERE expires_at < ?').run(now());
}

function verifyCsrf(ctx) {
  const sent = ctx.body?._csrf || ctx.req.headers['x-csrf-token'];
  const expected = ctx.session ? ctx.session.csrf : ctx.anonCsrf;
  if (!sent || !expected || sent.length !== expected.length ||
      !crypto.timingSafeEqual(Buffer.from(sent), Buffer.from(expected))) {
    throw new HttpError(403, 'Your form expired. Go back, refresh the page and try again.');
  }
}

// ---------- Users ----------

function upsertMetaUser(metaId, alias) {
  alias = String(alias || '').trim().slice(0, 64);
  if (!metaId || !alias) throw new UserError('Meta did not return a username for this account.');
  const d = db.get();
  const existing = d.prepare('SELECT * FROM users WHERE meta_id = ?').get(String(metaId));
  const role = config.ownerMetaIds.includes(String(metaId)) ? 'owner' : null;
  if (existing) {
    d.prepare('UPDATE users SET alias = ?, alias_lower = ?, last_login_at = ?, role = COALESCE(?, role) WHERE id = ?')
      .run(alias, alias.toLowerCase(), now(), role, existing.id);
    return d.prepare('SELECT * FROM users WHERE id = ?').get(existing.id);
  }
  const r = d.prepare('INSERT INTO users (meta_id, alias, alias_lower, role, last_login_at) VALUES (?,?,?,?,?)')
    .run(String(metaId), alias, alias.toLowerCase(), role || 'player', now());
  return d.prepare('SELECT * FROM users WHERE id = ?').get(r.lastInsertRowid);
}

// ---------- Meta Account Linking (auth.oculus.com / graph.oculus.com) ----------
// Docs: https://developers.meta.com/horizon/documentation/android-apps/ps-account-linking

function metaAuthorizeUrl() {
  const u = new URL(config.meta.ssoUrl);
  u.searchParams.set('redirect_uri', config.meta.redirectUri);
  u.searchParams.set('organization_id', config.meta.organizationId);
  return u.toString();
}

// Meta returns {yourLoginURL}#{base64(JSON {code, org_scoped_id})}. The browser forwards that fragment to us.
function decodeMetaFragment(fragment) {
  let s = String(fragment || '').replace(/^#/, '').trim();
  try { s = decodeURIComponent(s); } catch {}
  let json;
  try {
    json = JSON.parse(Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
  } catch {
    throw new UserError('Meta sent back an unreadable login response. Please try again.');
  }
  if (!json.code || !json.org_scoped_id) throw new UserError('Meta login was cancelled or incomplete.');
  return { code: String(json.code), orgScopedId: String(json.org_scoped_id) };
}

async function metaExchange({ code, orgScopedId }, fetchImpl = fetch) {
  const appToken = `OC|${config.meta.appId}|${config.meta.appSecret}`;
  const g = config.meta.graphUrl;

  const tokenUrl = new URL(`${g}/sso_authorize_code`);
  tokenUrl.searchParams.set('code', code);
  tokenUrl.searchParams.set('access_token', appToken);
  tokenUrl.searchParams.set('org_scoped_id', orgScopedId);
  const tRes = await fetchImpl(tokenUrl, { method: 'POST' });
  const tJson = await tRes.json().catch(() => ({}));
  if (!tRes.ok || !tJson.oauth_token) {
    console.error('[meta] code exchange failed', tRes.status, JSON.stringify(tJson).slice(0, 300));
    throw new UserError('Meta rejected the login (the code may have expired, or the account is under 13). Please try again.');
  }

  const meUrl = new URL(`${g}/me`);
  meUrl.searchParams.set('access_token', tJson.oauth_token);
  meUrl.searchParams.set('fields', 'id,alias');
  const mRes = await fetchImpl(meUrl);
  const me = await mRes.json().catch(() => ({}));
  if (!mRes.ok || !me.id || !me.alias) {
    console.error('[meta] /me failed', mRes.status, JSON.stringify(me).slice(0, 300));
    throw new UserError('Could not read your Meta username. Please try again.');
  }
  if (String(me.id) !== orgScopedId) throw new UserError('Meta account mismatch. Please try again.');
  return { metaId: String(me.id), alias: String(me.alias) };
}

// ---------- Guards ----------

function requireUser(ctx) {
  if (!ctx.user) {
    if (ctx.req.method === 'GET') {
      ctx.redirect(`/login?next=${encodeURIComponent(ctx.url.pathname + ctx.url.search)}`);
      return false;
    }
    throw new HttpError(401, 'Please log in first.');
  }
  return true;
}
const isAdmin = (u) => !!u && (u.role === 'admin' || u.role === 'owner');
function requireAdmin(ctx) {
  if (!requireUser(ctx)) return false;
  if (!isAdmin(ctx.user)) throw new HttpError(403, 'Only tournament admins can do that.');
  return true;
}

function audit(userId, action, detail = '') {
  db.get().prepare('INSERT INTO audit_log (user_id, action, detail) VALUES (?,?,?)')
    .run(userId || null, action, typeof detail === 'string' ? detail : JSON.stringify(detail));
}

module.exports = {
  SESSION_COOKIE, NONCE_COOKIE, token, sha256,
  createSession, loadSession, destroySession, purgeExpiredSessions, verifyCsrf,
  upsertMetaUser, metaAuthorizeUrl, decodeMetaFragment, metaExchange,
  requireUser, requireAdmin, isAdmin, audit,
};
