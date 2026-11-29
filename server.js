'use strict';
// ---- Startup self-check: fail with a clear list if files are missing from the deploy (e.g. folders not uploaded to GitHub).
{
  const fs = require('node:fs');
  const path = require('node:path');
  const required = [
    'src/config.js', 'src/db.js', 'src/http.js', 'src/auth.js', 'src/util.js',
    'src/services/bracket.js', 'src/services/teams.js', 'src/services/tournaments.js',
    'src/routes/auth.js', 'src/routes/public.js', 'src/routes/teams.js', 'src/routes/matches.js', 'src/routes/admin.js',
    'src/views/layout.js', 'src/views/ui.js',
    'public/css/app.css', 'public/js/app.js', 'public/img/robot.png', 'public/img/iaa-shield.png', 'public/img/favicon.png', 'public/img/logo-512.png',
  ];
  const missing = required.filter((f) => !fs.existsSync(path.join(__dirname, f)));
  if (missing.length) {
    console.error(`\n✖ OD Team Series cannot start: ${missing.length} required file(s) are missing next to server.js (${__dirname}):`);
    for (const f of missing) console.error('   - ' + f);
    console.error('\nUpload the complete project to GitHub, including the src/ and public/ folders, then redeploy.\n');
    process.exit(1);
  }
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 13)) {
    console.error(`\n✖ Node.js ${process.versions.node} is too old. OD Team Series needs Node 22.13 or newer (set NODE_VERSION=22 on Render).\n`);
    process.exit(1);
  }
}
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const config = require('./src/config');
const db = require('./src/db');
const auth = require('./src/auth');
const { Router, HttpError, parseCookies, cookie, readBody, rateLimiter } = require('./src/http');
const { html } = require('./src/util');
const { page } = require('./src/views/layout');
const teams = require('./src/services/teams');
const T = require('./src/services/tournaments');

const router = new Router();
require('./src/routes/auth')(router);
require('./src/routes/public')(router);
require('./src/routes/teams')(router);
require('./src/routes/matches')(router);
require('./src/routes/admin')(router);

const PUBLIC = path.join(__dirname, 'public');
const MIME = { '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webp': 'image/webp', '.txt': 'text/plain' };
const limitWrites = rateLimiter({ windowMs: 60_000, max: 120 });

const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; script-src 'self'; connect-src 'self'; form-action 'self' https://auth.oculus.com; frame-ancestors 'none'; base-uri 'self'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};

function serveStatic(req, res, pathname) {
  if (!pathname.startsWith('/css/') && !pathname.startsWith('/js/') && !pathname.startsWith('/img/') && pathname !== '/robots.txt') return false;
  const file = path.normalize(path.join(PUBLIC, pathname));
  if (!file.startsWith(PUBLIC + path.sep)) return false;
  let stat;
  try { stat = fs.statSync(file); } catch { return false; }
  if (!stat.isFile()) return false;
  res.writeHead(200, {
    'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
    'Content-Length': stat.size,
    'Cache-Control': config.isProd ? 'public, max-age=86400' : 'no-cache',
    'X-Content-Type-Options': 'nosniff',
  });
  if (req.method === 'HEAD') return res.end(), true;
  fs.createReadStream(file).pipe(res);
  return true;
}

function makeCtx(req, res, url) {
  const cookies = parseCookies(req.headers.cookie);
  const setCookies = [];
  const ctx = {
    req, res, url, cookies, query: url.searchParams, params: {}, body: {},
    ip: (config.isProd && req.headers['x-forwarded-for'] ? String(req.headers['x-forwarded-for']).split(',')[0].trim() : req.socket.remoteAddress) || 'unknown',
    done: false,
    setCookie(c) { setCookies.push(c); },
    send(status, body, headers = {}) {
      if (ctx.done) return;
      ctx.done = true;
      res.writeHead(status, { ...SECURITY_HEADERS, 'Set-Cookie': setCookies, ...headers });
      res.end(body);
    },
    html(body, status = 200) { ctx.send(status, String(body), { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); },
    json(obj, status = 200) { ctx.send(status, JSON.stringify(obj), { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); },
    redirect(loc, status = 303) { ctx.send(status, '', { Location: loc }); },
    render(opts, status = 200) { ctx.html(page(ctx, opts), status); },
    setFlash(msg, type = 'success') { ctx.setCookie(cookie('odts_flash', JSON.stringify({ msg, type }), { maxAge: 60 })); },
    flashRedirect(loc, msg, type = 'success') { ctx.setFlash(msg, type); ctx.redirect(loc); },
    flashBack(msg, type = 'success') { ctx.flashRedirect(backUrl(ctx), msg, type); },
  };
  return ctx;
}

function backUrl(ctx) {
  const ref = ctx.req.headers.referer;
  if (ref) {
    try {
      const u = new URL(ref);
      if (u.host === ctx.req.headers.host) return u.pathname + u.search;
    } catch {}
  }
  return '/';
}

const wantsJson = (ctx) => (ctx.req.headers['content-type'] || '').includes('application/json') || ctx.url.pathname.startsWith('/api/');

function errorPage(ctx, status, message) {
  const titles = { 404: 'Lost in the drift', 403: 'Not allowed', 401: 'Log in required', 429: 'Slow down', 500: 'Something broke' };
  ctx.render({
    title: titles[status] || 'Error',
    body: html`<section class="wrap narrow section center error-page">
      <img src="/img/robot.png" alt="" width="220">
      <p class="eyebrow">Error ${status}</p>
      <h1 class="display-sm">${titles[status] || 'Error'}</h1>
      <p class="lead">${message}</p>
      <a class="btn primary" href="/">Back to home</a>
    </section>`,
  }, status);
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  if ((req.method === 'GET' || req.method === 'HEAD') && serveStatic(req, res, url.pathname)) return;
  const ctx = makeCtx(req, res, url);
  try {
    if (url.pathname === '/healthz') return ctx.json({ ok: true });

    // Session
    const s = auth.loadSession(ctx.cookies[auth.SESSION_COOKIE]);
    if (s) { ctx.session = s; ctx.user = s.user; }
    else if (ctx.cookies[auth.SESSION_COOKIE]) ctx.setCookie(cookie(auth.SESSION_COOKIE, '', { maxAge: 0 }));
    // Anonymous CSRF (double-submit cookie) for logged-out forms such as login.
    ctx.anonCsrf = ctx.cookies.odts_csrf && /^[\w-]{20,64}$/.test(ctx.cookies.odts_csrf) ? ctx.cookies.odts_csrf : null;
    if (!ctx.anonCsrf) { ctx.anonCsrf = auth.token(24); ctx.setCookie(cookie('odts_csrf', ctx.anonCsrf, { maxAge: 86400 })); }

    // Flash (one-time)
    if (ctx.cookies.odts_flash) {
      try { const f = JSON.parse(ctx.cookies.odts_flash); if (f && typeof f.msg === 'string') ctx.flash = { msg: f.msg.slice(0, 400), type: ['success', 'error', 'info'].includes(f.type) ? f.type : 'info' }; } catch {}
      if (req.method === 'GET') ctx.setCookie(cookie('odts_flash', '', { maxAge: 0 }));
    }
    if (ctx.user) ctx.inviteCount = teams.pendingInvitesForUser(ctx.user.id).length;

    const method = req.method === 'HEAD' ? 'GET' : req.method;
    const match = router.match(method, url.pathname);
    if (!match) throw new HttpError(404, "That page doesn't exist — it may have drifted off into space.");
    ctx.params = match.params;

    if (method === 'POST') {
      if (!limitWrites(ctx.ip)) throw new HttpError(429, 'Too many actions in a short time. Wait a moment and try again.');
      // Same-origin check as defence-in-depth alongside CSRF tokens.
      const origin = req.headers.origin;
      let originHost = null;
      try { originHost = origin && origin !== 'null' ? new URL(origin).host : null; } catch { originHost = 'invalid'; }
      if (originHost && originHost !== req.headers.host) throw new HttpError(403, 'Cross-site request blocked.');
      ctx.body = await readBody(req);
      if (!url.pathname.startsWith('/auth/meta/complete')) auth.verifyCsrf(ctx);
    }

    for (const h of match.handlers) {
      await h(ctx);
      if (ctx.done) break;
    }
    if (!ctx.done) throw new HttpError(500, 'No response was produced.');
  } catch (err) {
    if (ctx.done) { console.error(err); return; }
    if (err.userFacing) {
      if (wantsJson(ctx)) return ctx.json({ error: err.message }, 400);
      return ctx.flashRedirect(backUrl(ctx), err.message, 'error');
    }
    const status = err.status || 500;
    if (status >= 500) console.error(err);
    const msg = status >= 500 ? 'An unexpected error happened. It has been logged.' : err.message;
    if (wantsJson(ctx)) return ctx.json({ error: msg }, status);
    if (status === 401 && req.method === 'POST') return ctx.flashRedirect(`/login?next=${encodeURIComponent(backUrl(ctx))}`, 'Please log in first.', 'error');
    if (status === 403 && req.method === 'POST') return ctx.flashRedirect(backUrl(ctx), msg, 'error');
    errorPage(ctx, status, msg);
  }
}

function start() {
  db.get(); // open + migrate
  const server = http.createServer((req, res) => { handle(req, res).catch((e) => { console.error(e); try { res.end(); } catch {} }); });
  server.listen(config.port, () => {
    console.log(`OD Team Series running at ${config.baseUrl} (port ${config.port})`);
    if (!config.metaConfigured) console.warn('⚠  Meta login is not configured — set META_APP_ID, META_APP_SECRET and META_ORGANIZATION_ID.');
    if (config.devLogin) console.warn('⚠  DEV_LOGIN is enabled. Never use this in production.');
  });
  // Scheduler: close registration + generate brackets when deadlines pass.
  const tick = () => {
    try {
      for (const r of T.runScheduledClosures()) console.log('[scheduler] tournament', r.id, r.ok ? `bracket generated (${r.teams} teams)` : r.reason);
      auth.purgeExpiredSessions();
    } catch (e) { console.error('[scheduler]', e); }
  };
  tick();
  setInterval(tick, 30_000).unref();
  return server;
}

if (require.main === module) start();
module.exports = { handle, start };
