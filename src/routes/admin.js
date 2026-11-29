'use strict';
const db = require('../db');
const T = require('../services/tournaments');
const B = require('../services/bracket');
const { html, int } = require('../util');
const { HttpError, UserError } = require('../http');
const { csrf } = require('../views/layout');
const ui = require('../views/ui');
const auth = require('../auth');

const d = () => db.get();

function adminNav(ctx) {
  const p = ctx.url.pathname;
  const l = (href, label) => html`<a href="${href}" class="${p === href ? 'active' : ''}">${label}</a>`;
  return html`<nav class="tabs admin-tabs">${l('/admin', 'Dashboard')}${l('/admin/tournaments/new', 'New tournament')}${l('/admin/users', 'Users & roles')}${l('/admin/log', 'Audit log')}</nav>`;
}

function dt(name, label, value, required = false) {
  return html`<label>${label}${required ? '' : html` <span class="muted">(optional)</span>`}
    <input type="datetime-local" data-iso-target="${name}" ${required ? 'required' : ''}>
    <input type="hidden" name="${name}" value="${value || ''}"></label>`;
}

function tournamentForm(ctx, t = {}, action) {
  const locked = !!t.bracket_generated_at;
  const sel = (name, opts, val) => html`<select name="${name}" ${locked && ['seeding'].includes(name) ? 'disabled' : ''}>${opts.map(([v, l]) => html`<option value="${v}" ${String(val) === String(v) ? 'selected' : ''}>${l}</option>`)}</select>`;
  const bo = [[1, 'Best of 1'], [3, 'Best of 3'], [5, 'Best of 5'], [7, 'Best of 7']];
  return html`<form method="post" action="${action}" class="form" data-iso-form>
    ${csrf(ctx)}
    <label>Tournament name<input name="name" required maxlength="80" value="${t.name || ''}" placeholder="OD Team Series — Season 1 Cup"></label>
    <label>Short summary <span class="muted">(shown on cards)</span><input name="summary" maxlength="200" value="${t.summary || ''}"></label>
    <div class="form-row">
      <label class="grow">Game mode<input name="game_mode" maxlength="60" value="${t.game_mode || ''}" placeholder="e.g. Competitive 4v4"></label>
      <label class="grow">Prize<input name="prize" maxlength="120" value="${t.prize || ''}" placeholder="e.g. £100 + Champion role"></label>
    </div>
    <fieldset ${locked ? 'disabled' : ''}><legend>Schedule${locked ? ' (locked — bracket generated)' : ''}</legend>
      <div class="form-row">
        ${dt('registration_opens_at', 'Registration opens', t.registration_opens_at)}
        ${dt('registration_closes_at', 'Registration closes', t.registration_closes_at, true)}
        ${dt('starts_at', 'Tournament starts', t.starts_at)}
      </div>
      <p class="muted small">Times are in your local time zone. The bracket is generated automatically when registration closes.</p>
    </fieldset>
    ${locked ? html`<input type="hidden" name="registration_closes_at" value="${t.registration_closes_at}"><input type="hidden" name="max_teams" value="${t.max_teams}"><input type="hidden" name="min_roster" value="${t.min_roster}"><input type="hidden" name="seeding" value="${t.seeding}"><input type="hidden" name="starts_at" value="${t.starts_at || ''}"><input type="hidden" name="registration_opens_at" value="${t.registration_opens_at || ''}">` : ''}
    <fieldset><legend>Format — single elimination</legend>
      <div class="form-row">
        <label>Max teams<input type="number" name="max_teams" min="2" max="128" value="${t.max_teams || 16}" ${locked ? 'disabled' : ''}></label>
        <label>Min roster<input type="number" name="min_roster" min="1" max="6" value="${t.min_roster || 4}" ${locked ? 'disabled' : ''}></label>
        <label>Matches${sel('best_of', bo, t.best_of || 3)}</label>
        <label>Grand final${sel('final_best_of', bo, t.final_best_of || 5)}</label>
        <label>Seeding${sel('seeding', [['random', 'Random (fair draw)'], ['registration', 'Registration order'], ['manual', 'Manual seeds']], t.seeding || 'random')}</label>
      </div>
    </fieldset>
    <label>Description <span class="muted">(supports ## headings, - lists, **bold**)</span><textarea name="description" rows="8" maxlength="10000">${t.description || ''}</textarea></label>
    <label>Rules<textarea name="rules" rows="10" maxlength="20000">${t.rules || ''}</textarea></label>
    <button class="btn primary">${t.id ? 'Save changes' : 'Create as draft'}</button>
  </form>`;
}

module.exports = (r) => {
  r.get('/admin', (ctx) => {
    if (!auth.requireAdmin(ctx)) return;
    const list = T.listTournaments({ includeDrafts: true });
    const disputes = d().prepare(`SELECT m.id, m.round, t.name AS tname, t1.name AS a, t2.name AS b, m.status FROM matches m
      JOIN tournaments t ON t.id=m.tournament_id LEFT JOIN teams t1 ON t1.id=m.team1_id LEFT JOIN teams t2 ON t2.id=m.team2_id
      WHERE m.status='disputed' OR (m.status='reported' AND m.reported_at < ?) ORDER BY m.status='disputed' DESC, m.reported_at`).all(new Date(Date.now() - 2 * 3600e3).toISOString());
    ctx.render({
      title: 'Admin',
      body: html`<section class="wrap section">
        <h1 class="display-sm">Admin</h1>${adminNav(ctx)}
        ${disputes.length ? html`<h2 class="group-title">Needs a decision</h2><div class="stack">${disputes.map((m) => html`
          <a class="panel row-link" href="/matches/${m.id}"><span class="pill status-${m.status}">${m.status === 'disputed' ? 'Disputed' : 'Unconfirmed 2h+'}</span><b>${m.a} vs ${m.b}</b><span class="muted">${m.tname}</span></a>`)}</div>` : ''}
        <h2 class="group-title">Tournaments</h2>
        ${list.length ? html`<div class="table-wrap"><table class="table">
          <thead><tr><th>Name</th><th>Status</th><th>Teams</th><th>Registration closes</th><th></th></tr></thead>
          <tbody>${list.map((t) => html`<tr>
            <td><a href="/admin/tournaments/${t.id}"><b>${t.name}</b></a>${T.needsAttention(t) ? html`<div class="warn small">⚠ ${T.needsAttention(t)}</div>` : ''}</td>
            <td>${ui.phasePill(t.phase)}</td><td>${t.team_count}/${t.max_teams}</td><td>${ui.time(t.registration_closes_at)}</td>
            <td class="right"><a class="btn ghost xs" href="/admin/tournaments/${t.id}">Manage</a></td></tr>`)}</tbody></table></div>`
        : ui.empty('No tournaments yet', 'Create your first one.', html`<a class="btn primary" href="/admin/tournaments/new">New tournament</a>`)}
      </section>`,
    });
  });

  r.get('/admin/tournaments/new', (ctx) => {
    if (!auth.requireAdmin(ctx)) return;
    ctx.render({ title: 'New tournament', body: html`<section class="wrap narrow section"><h1 class="display-sm">New tournament</h1>${adminNav(ctx)}<div class="panel">${tournamentForm(ctx, {}, '/admin/tournaments')}</div></section>` });
  });
  r.post('/admin/tournaments', (ctx) => {
    auth.requireAdmin(ctx);
    const t = T.createTournament(ctx.user, ctx.body);
    ctx.flashRedirect(`/admin/tournaments/${t.id}`, 'Draft created. Publish it when you are ready for teams to see it.');
  });

  r.get('/admin/tournaments/:id', (ctx) => {
    if (!auth.requireAdmin(ctx)) return;
    const t = T.getTournament(int(ctx.params.id, 0));
    if (!t) throw new HttpError(404, 'Tournament not found');
    const phase = T.phase(t);
    const regs = T.registrations(t.id);
    const ms = T.matches(t.id);
    const rounds = ms.length ? Math.max(...ms.map((m) => m.round)) : 0;
    const attention = T.needsAttention(t);
    const action = (path, label, cls = 'ghost', confirm = '') => html`<form method="post" action="/admin/tournaments/${t.id}/${path}" ${confirm ? html`data-confirm="${confirm}"` : ''}>${csrf(ctx)}<button class="btn ${cls} sm">${label}</button></form>`;
    const activeRegs = regs.filter((x) => ['registered', 'confirmed'].includes(x.status));

    ctx.render({
      title: `Manage ${t.name}`,
      body: html`<section class="wrap section">
        <div class="crumbs"><a href="/admin">Admin</a></div>
        <div class="section-head"><div>${ui.phasePill(phase)}<h1 class="display-sm">${t.name}</h1></div>
          <a class="btn ghost sm" href="/tournaments/${t.slug}">View public page</a></div>
        ${attention ? html`<div class="flash error">⚠ ${attention}</div>` : ''}
        <div class="panel btn-row wrap-row">
          ${t.status === 'draft' ? action('publish', 'Publish', 'primary', 'Publish this tournament? Teams can see it and register when registration opens.') : ''}
          ${t.status === 'published' && !t.bracket_generated_at ? action('unpublish', 'Unpublish') : ''}
          ${t.status === 'published' && !t.bracket_generated_at ? action('generate', 'Close registration & generate bracket', 'primary', `Close registration now and generate the bracket with ${activeRegs.length} team(s)?`) : ''}
          ${t.bracket_generated_at ? action('reset-bracket', 'Reset bracket', 'danger', 'Delete the bracket and ALL match results? Registrations are kept.') : ''}
          ${['draft', 'published', 'in_progress'].includes(t.status) ? action('cancel', 'Cancel tournament', 'danger', 'Cancel this tournament?') : ''}
          ${t.status === 'cancelled' && !t.bracket_generated_at ? action('reopen', 'Restore as draft') : ''}
          ${['draft', 'cancelled'].includes(t.status) ? action('delete', 'Delete', 'danger', 'Permanently delete this tournament and its registrations?') : ''}
        </div>

        <div class="cols">
          <div>
            <h2 class="group-title">Registrations (${activeRegs.length}/${t.max_teams})</h2>
            ${regs.length ? html`<form method="post" action="/admin/tournaments/${t.id}/seeds" id="seed-form">${csrf(ctx)}</form>
            <div class="table-wrap"><table class="table">
              <thead><tr><th>Seed</th><th>Team</th><th>Players</th><th>Status</th><th></th></tr></thead>
              <tbody>${regs.map((x) => html`<tr class="${['withdrawn', 'removed', 'ineligible'].includes(x.status) ? 'dim' : ''}">
                <td>${t.seeding === 'manual' && !t.bracket_generated_at && x.status === 'registered'
                  ? html`<input form="seed-form" type="number" min="1" class="seed-input" name="seed_${x.id}" value="${x.seed ?? ''}">`
                  : x.seed ?? '—'}</td>
                <td>${ui.teamLink(x.team_name, x.team_slug, x.team_tag)}</td>
                <td class="${x.member_count < t.min_roster ? 'warn' : ''}">${x.member_count}</td>
                <td><span class="pill">${x.status}</span> ${ui.placement(x.placement)}</td>
                <td class="right">${!t.bracket_generated_at ? (x.status === 'registered'
                  ? html`<form method="post" action="/admin/registrations/${x.id}/remove" data-confirm="Remove ${x.team_name}?">${csrf(ctx)}<button class="btn danger xs">Remove</button></form>`
                  : html`<form method="post" action="/admin/registrations/${x.id}/restore">${csrf(ctx)}<button class="btn ghost xs">Restore</button></form>`) : ''}</td>
              </tr>`)}</tbody></table></div>
            ${t.seeding === 'manual' && !t.bracket_generated_at ? html`<button form="seed-form" class="btn ghost sm">Save seeds</button><p class="muted small">Unseeded teams are placed randomly after seeded ones.</p>` : ''}`
            : html`<p class="muted">No registrations yet.</p>`}
          </div>
          <div>
            <h2 class="group-title">Edit details</h2>
            <div class="panel">${tournamentForm(ctx, t, `/admin/tournaments/${t.id}`)}</div>
          </div>
        </div>

        ${ms.length ? html`<h2 class="group-title">Matches</h2>
          <div class="table-wrap"><table class="table">
            <thead><tr><th>Round</th><th>Match</th><th>Score</th><th>Status</th><th></th></tr></thead>
            <tbody>${ms.filter((m) => m.status !== 'bye').map((m) => html`<tr>
              <td>${B.roundName(m.round, rounds)}</td>
              <td>${m.team1_name || 'TBD'} <span class="muted">vs</span> ${m.team2_name || 'TBD'}</td>
              <td>${m.team1_score ?? ''}${m.team1_score !== null ? '–' : ''}${m.team2_score ?? ''}</td>
              <td><span class="pill status-${m.status}">${m.status}</span></td>
              <td class="right"><a href="/matches/${m.id}" class="btn ghost xs">Open</a></td></tr>`)}</tbody></table></div>` : ''}
      </section>`,
    });
  });

  r.post('/admin/tournaments/:id', (ctx) => {
    auth.requireAdmin(ctx);
    T.updateTournament(ctx.user, int(ctx.params.id), ctx.body);
    ctx.flashBack('Tournament saved.');
  });
  for (const a of ['publish', 'unpublish', 'cancel', 'reopen']) {
    r.post(`/admin/tournaments/:id/${a}`, (ctx) => {
      auth.requireAdmin(ctx);
      T.setStatus(ctx.user, int(ctx.params.id), a);
      ctx.flashBack({ publish: 'Tournament published.', unpublish: 'Tournament moved back to draft.', cancel: 'Tournament cancelled.', reopen: 'Tournament restored as draft.' }[a]);
    });
  }
  r.post('/admin/tournaments/:id/delete', (ctx) => {
    auth.requireAdmin(ctx);
    T.deleteTournament(ctx.user, int(ctx.params.id));
    ctx.flashRedirect('/admin', 'Tournament deleted.');
  });
  r.post('/admin/tournaments/:id/generate', (ctx) => {
    auth.requireAdmin(ctx);
    const res = T.closeAndGenerate(int(ctx.params.id), ctx.user);
    if (!res.ok) throw new UserError(res.reason.replace(/^NEEDS_ATTENTION:\s*/, ''));
    ctx.flashBack(`Bracket generated: ${res.teams} teams, ${res.rounds} rounds.`);
  });
  r.post('/admin/tournaments/:id/reset-bracket', (ctx) => {
    auth.requireAdmin(ctx);
    T.resetBracket(ctx.user, int(ctx.params.id));
    ctx.flashBack('Bracket reset. Regenerate it when ready.', 'info');
  });
  r.post('/admin/tournaments/:id/seeds', (ctx) => {
    auth.requireAdmin(ctx);
    const seeds = {};
    for (const [k, v] of Object.entries(ctx.body)) if (k.startsWith('seed_')) seeds[k.slice(5)] = v;
    T.setSeeds(ctx.user, int(ctx.params.id), seeds);
    ctx.flashBack('Seeds saved.');
  });
  r.post('/admin/registrations/:id/remove', (ctx) => {
    auth.requireAdmin(ctx);
    T.adminRemoveRegistration(ctx.user, int(ctx.params.id));
    ctx.flashBack('Team removed from tournament.');
  });
  r.post('/admin/registrations/:id/restore', (ctx) => {
    auth.requireAdmin(ctx);
    T.adminRestoreRegistration(ctx.user, int(ctx.params.id));
    ctx.flashBack('Team restored.');
  });
  r.post('/admin/matches/:id/result', (ctx) => {
    auth.requireAdmin(ctx);
    T.adminSetResult(ctx.user, int(ctx.params.id), Number(ctx.body.team1_score), Number(ctx.body.team2_score));
    ctx.flashBack('Result saved. Winner advanced.');
  });
  r.post('/admin/matches/:id/reset', (ctx) => {
    auth.requireAdmin(ctx);
    T.adminResetMatch(ctx.user, int(ctx.params.id));
    ctx.flashBack('Match reset.', 'info');
  });

  // ---------- Users & roles ----------
  r.get('/admin/users', (ctx) => {
    if (!auth.requireAdmin(ctx)) return;
    const q = (ctx.query.get('q') || '').trim().toLowerCase().slice(0, 40);
    const users = d().prepare(`SELECT * FROM users WHERE (?='' OR alias_lower LIKE ?) ORDER BY CASE role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, alias_lower LIMIT 200`).all(q, `%${q}%`);
    const isOwner = ctx.user.role === 'owner';
    ctx.render({
      title: 'Users',
      body: html`<section class="wrap section"><h1 class="display-sm">Users & roles</h1>${adminNav(ctx)}
        <form class="search" method="get"><input name="q" value="${q}" placeholder="Search usernames"><button class="btn ghost sm">Search</button></form>
        ${!isOwner ? html`<p class="muted small">Only the site owner can grant or remove admin rights.</p>` : ''}
        <div class="table-wrap"><table class="table"><thead><tr><th>Player</th><th>Role</th><th>Meta ID</th><th>Last login</th><th></th></tr></thead>
        <tbody>${users.map((u) => html`<tr class="${u.banned ? 'dim' : ''}">
          <td><a href="/players/${u.id}">${u.alias}</a>${u.banned ? html` <span class="pill phase-cancelled">Suspended</span>` : ''}</td>
          <td><span class="role">${u.role}</span></td><td class="mono small">${u.meta_id}</td><td>${ui.time(u.last_login_at, 'relative')}</td>
          <td class="right btn-row">
            ${isOwner && u.role !== 'owner' ? html`<form method="post" action="/admin/users/${u.id}/role">${csrf(ctx)}<input type="hidden" name="role" value="${u.role === 'admin' ? 'player' : 'admin'}"><button class="btn ghost xs">${u.role === 'admin' ? 'Remove admin' : 'Make admin'}</button></form>` : ''}
            ${u.role === 'player' || (isOwner && u.role !== 'owner') ? html`<form method="post" action="/admin/users/${u.id}/ban" data-confirm="${u.banned ? 'Restore' : 'Suspend'} ${u.alias}?">${csrf(ctx)}<button class="btn ${u.banned ? 'ghost' : 'danger'} xs">${u.banned ? 'Restore' : 'Suspend'}</button></form>` : ''}
          </td></tr>`)}</tbody></table></div>
      </section>`,
    });
  });
  r.post('/admin/users/:id/role', (ctx) => {
    auth.requireAdmin(ctx);
    if (ctx.user.role !== 'owner') throw new UserError('Only the owner can change roles.');
    const target = d().prepare('SELECT * FROM users WHERE id=?').get(int(ctx.params.id, 0));
    if (!target || target.role === 'owner') throw new UserError('Cannot change that user.');
    const role = ctx.body.role === 'admin' ? 'admin' : 'player';
    d().prepare('UPDATE users SET role=? WHERE id=?').run(role, target.id);
    auth.audit(ctx.user.id, 'user.role', `${target.alias} -> ${role}`);
    ctx.flashBack(`${target.alias} is now ${role === 'admin' ? 'an admin' : 'a player'}.`);
  });
  r.post('/admin/users/:id/ban', (ctx) => {
    auth.requireAdmin(ctx);
    const target = d().prepare('SELECT * FROM users WHERE id=?').get(int(ctx.params.id, 0));
    if (!target || target.role === 'owner' || (target.role === 'admin' && ctx.user.role !== 'owner')) throw new UserError('Cannot change that user.');
    d().prepare('UPDATE users SET banned=? WHERE id=?').run(target.banned ? 0 : 1, target.id);
    if (!target.banned) d().prepare('DELETE FROM sessions WHERE user_id=?').run(target.id);
    auth.audit(ctx.user.id, target.banned ? 'user.unban' : 'user.ban', target.alias);
    ctx.flashBack(`${target.alias} ${target.banned ? 'restored' : 'suspended'}.`);
  });

  r.get('/admin/log', (ctx) => {
    if (!auth.requireAdmin(ctx)) return;
    const rows = d().prepare('SELECT a.*, u.alias FROM audit_log a LEFT JOIN users u ON u.id=a.user_id ORDER BY a.id DESC LIMIT 300').all();
    ctx.render({
      title: 'Audit log',
      body: html`<section class="wrap section"><h1 class="display-sm">Audit log</h1>${adminNav(ctx)}
        <div class="table-wrap"><table class="table"><thead><tr><th>When</th><th>Who</th><th>Action</th><th>Detail</th></tr></thead>
        <tbody>${rows.map((a) => html`<tr><td>${ui.time(a.created_at)}</td><td>${a.alias || html`<span class="muted">system</span>`}</td><td class="mono small">${a.action}</td><td class="small">${a.detail}</td></tr>`)}</tbody></table></div>
      </section>`,
    });
  });
};
