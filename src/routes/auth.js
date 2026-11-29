'use strict';
const config = require('../config');
const auth = require('../auth');
const { html } = require('../util');
const { HttpError, UserError, cookie, rateLimiter } = require('../http');
const { csrf } = require('../views/layout');

const limitLogin = rateLimiter({ windowMs: 60_000, max: 20 });
const safeNext = (n) => (typeof n === 'string' && /^\/(?!\/)[^\s\\]*$/.test(n) ? n : '/');

module.exports = (r) => {
  r.get('/login', (ctx) => {
    if (ctx.user) return ctx.redirect(safeNext(ctx.query.get('next')));
    const next = safeNext(ctx.query.get('next'));
    ctx.render({
      title: 'Log in',
      body: html`
      <section class="wrap narrow auth-card">
        <img src="/img/robot.png" alt="" class="auth-robot">
        <h1 class="display-sm">Log in</h1>
        <p class="lead">Sign in with your Meta account. Your Meta Quest username becomes your OD Team Series name.</p>
        ${config.metaConfigured
          ? html`<a class="btn primary lg block" href="/auth/meta/start?next=${encodeURIComponent(next)}">
              <svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M6.9 5C4.2 5 2 8.6 2 12.6 2 15.4 3.3 17 5.3 17c1.6 0 2.8-1 4.6-4l1.1-1.8.4.7c1.9 3.3 3.3 5.1 5.6 5.1 2.6 0 4.9-2.3 4.9-6.3C21.9 7.6 19.6 5 17 5c-1.8 0-3.3 1.2-4.9 3.6C10.5 6.2 9 5 6.9 5Zm-.2 2.5c1.1 0 2 .8 3.9 3.7l-.9 1.5C8.1 15.4 7.1 15 6 15c-1.1 0-1.7-1-1.7-2.6 0-2.6 1.1-4.9 2.4-4.9Zm10.1 0c1.6 0 2.9 2.2 2.9 4.8 0 1.6-.6 2.7-1.8 2.7-1.1 0-1.9-.8-3.9-4.2l-.6-1C14.6 8.4 15.6 7.5 16.8 7.5Z"/></svg>
              Continue with Meta</a>
             <p class="muted small center">You'll be sent to Meta (auth.oculus.com) to approve linking. We only receive your Meta username and an app-scoped ID — never your password or email.</p>`
          : html`<div class="flash error">Meta login hasn't been configured on this server yet. The site owner needs to set <code>META_APP_ID</code>, <code>META_APP_SECRET</code> and <code>META_ORGANIZATION_ID</code>.</div>`}
        ${config.devLogin ? html`
          <details class="dev-login" open>
            <summary>Development login (disabled in production)</summary>
            <form method="post" action="/auth/dev">
              ${csrf(ctx)}<input type="hidden" name="next" value="${next}">
              <label>Test username<input name="alias" required maxlength="32" placeholder="e.g. DriftKing"></label>
              <button class="btn ghost">Sign in as test user</button>
            </form>
          </details>` : ''}
      </section>`,
    });
  });

  // Step 1: send the player to Meta.
  r.get('/auth/meta/start', (ctx) => {
    if (!config.metaConfigured) throw new UserError('Meta login is not configured.');
    const nonce = auth.token(16);
    ctx.setCookie(cookie(auth.NONCE_COOKIE, `${nonce}|${safeNext(ctx.query.get('next'))}`, { maxAge: 600 }));
    ctx.redirect(auth.metaAuthorizeUrl());
  });

  // Step 2: Meta redirects here with the result in the URL fragment (#base64json), which only the browser can read.
  // public/js/app.js reads it and POSTs it to /auth/meta/complete.
  r.get('/auth/meta/callback', (ctx) => {
    ctx.render({
      title: 'Signing in',
      body: html`<section class="wrap narrow auth-card" data-meta-callback data-csrf="${ctx.session ? ctx.session.csrf : ctx.anonCsrf}">
        <img src="/img/robot.png" alt="" class="auth-robot spin">
        <h1 class="display-sm">Linking your Meta account…</h1>
        <p class="muted" data-callback-status>One moment.</p>
        <noscript><p>JavaScript is required to finish signing in.</p></noscript>
      </section>`,
    });
  });

  // Step 3: exchange the code with graph.oculus.com, read the alias, start a session.
  r.post('/auth/meta/complete', async (ctx) => {
    if (!limitLogin(ctx.ip)) throw new HttpError(429, 'Too many login attempts. Wait a minute and try again.');
    auth.verifyCsrf(ctx);
    const [nonce, next] = String(ctx.cookies[auth.NONCE_COOKIE] || '').split('|');
    if (!nonce) throw new UserError('Your login session expired. Please start again from the login page.');
    const parsed = auth.decodeMetaFragment(ctx.body.fragment);
    const profile = await auth.metaExchange(parsed);
    const user = auth.upsertMetaUser(profile.metaId, profile.alias);
    if (user.banned) throw new UserError('This account has been suspended.');
    const s = auth.createSession(user.id);
    ctx.setCookie(cookie(auth.SESSION_COOKIE, s.raw, { maxAge: s.maxAge }));
    ctx.setCookie(cookie(auth.NONCE_COOKIE, '', { maxAge: 0 }));
    auth.audit(user.id, 'auth.login', 'meta');
    ctx.json({ ok: true, next: safeNext(next) });
  });

  if (config.devLogin) {
    r.post('/auth/dev', (ctx) => {
      auth.verifyCsrf(ctx);
      const alias = String(ctx.body.alias || '').trim().slice(0, 32);
      if (!/^[A-Za-z0-9_.-]{2,32}$/.test(alias)) throw new UserError('Use 2–32 letters, numbers, _ . or -');
      const existing = require('../db').get().prepare('SELECT meta_id FROM users WHERE alias_lower = ?').get(alias.toLowerCase());
      const user = auth.upsertMetaUser(existing ? existing.meta_id : `dev-${alias.toLowerCase()}`, alias);
      const s = auth.createSession(user.id);
      ctx.setCookie(cookie(auth.SESSION_COOKIE, s.raw, { maxAge: s.maxAge }));
      ctx.redirect(safeNext(ctx.body.next));
    });
  }

  r.post('/logout', (ctx) => {
    if (ctx.session) { auth.verifyCsrf(ctx); auth.destroySession(ctx.session.idHash); }
    ctx.setCookie(cookie(auth.SESSION_COOKIE, '', { maxAge: 0 }));
    ctx.redirect('/');
  });
};
