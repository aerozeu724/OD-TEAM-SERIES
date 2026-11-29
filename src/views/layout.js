'use strict';
const { html, raw } = require('../util');

function nav(ctx) {
  const u = ctx.user;
  const p = ctx.url.pathname;
  const link = (href, label) => html`<a href="${href}" class="${p === href || p.startsWith(href + '/') ? 'active' : ''}">${label}</a>`;
  return html`
  <header class="site-header">
    <div class="wrap header-inner">
      <a href="/" class="brand" aria-label="OD Team Series home">
        <img src="/img/robot.png" alt="" class="brand-mark" width="44" height="30">
        <span class="brand-word">OD<span> TEAM SERIES</span></span>
      </a>
      <input type="checkbox" id="nav-toggle" class="nav-toggle" aria-label="Menu">
      <label for="nav-toggle" class="nav-burger"><span></span><span></span><span></span></label>
      <nav class="nav">
        ${link('/tournaments', 'Tournaments')}
        ${link('/teams', 'Teams')}
        ${link('/players', 'Players')}
        ${u && (u.role === 'admin' || u.role === 'owner') ? link('/admin', 'Admin') : ''}
        <span class="nav-spacer"></span>
        ${u ? html`
          <a href="/invites" class="nav-invites ${ctx.inviteCount ? 'has' : ''}" title="Team invites">
            Invites${ctx.inviteCount ? html`<b class="badge">${ctx.inviteCount}</b>` : ''}
          </a>
          <a href="/players/${u.id}" class="nav-user"><span class="avatar sm">${u.alias.slice(0, 1).toUpperCase()}</span>${u.alias}</a>
          <form method="post" action="/logout" class="inline">${csrf(ctx)}<button class="btn ghost sm">Log out</button></form>
        ` : html`<a href="/login" class="btn primary sm">Log in with Meta</a>`}
      </nav>
    </div>
  </header>`;
}

const csrf = (ctx) => html`<input type="hidden" name="_csrf" value="${ctx.session ? ctx.session.csrf : ctx.anonCsrf}">`;

function flash(ctx) {
  if (!ctx.flash) return '';
  return html`<div class="wrap"><div class="flash ${ctx.flash.type}" role="status">${ctx.flash.msg}</div></div>`;
}

function page(ctx, { title, body, description, wide = false }) {
  const t = title ? `${title} · OD Team Series` : 'OD Team Series — Orion Drift Team Tournaments';
  return html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${t}</title>
<meta name="description" content="${description || 'Competitive Orion Drift team tournaments. Build your squad, register, and climb the bracket.'}">
<meta name="theme-color" content="#0a0a0b">
<meta property="og:title" content="${t}">
<meta property="og:image" content="/img/logo-512.png">
<link rel="icon" href="/img/favicon.png">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Archivo:wdth,wght@62..125,400..900&display=swap">
<link rel="stylesheet" href="/css/app.css?v=1">
<script src="/js/app.js?v=1" defer></script>
</head>
<body>
${nav(ctx)}
${flash(ctx)}
<main class="${wide ? 'wide' : ''}">${body}</main>
<footer class="site-footer">
  <div class="wrap footer-inner">
    <div class="footer-brand">
      <img src="/img/iaa-shield.png" alt="IAA" width="34" height="41">
      <div><strong>OD TEAM SERIES</strong><small>Orion Drift competitive team tournaments</small></div>
    </div>
    <nav class="footer-links">
      <a href="/tournaments">Tournaments</a><a href="/teams">Teams</a><a href="/players">Players</a><a href="/privacy">Privacy</a>
    </nav>
    <small class="muted">Community-run. Not affiliated with Meta or the developers of Orion Drift.</small>
  </div>
</footer>
</body>
</html>`;
}

module.exports = { page, csrf, raw };
