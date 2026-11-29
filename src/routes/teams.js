'use strict';
const config = require('../config');
const teams = require('../services/teams');
const { html, markdown, int } = require('../util');
const { HttpError } = require('../http');
const { csrf } = require('../views/layout');
const ui = require('../views/ui');
const auth = require('../auth');
const { teamCard } = require('./public');

function teamForm(ctx, team = {}, action) {
  return html`<form method="post" action="${action}" class="form">
    ${csrf(ctx)}
    <div class="form-row">
      <label class="grow">Team name<input name="name" required minlength="3" maxlength="32" value="${team.name || ''}" placeholder="e.g. Zero-G Syndicate"></label>
      <label class="w-tag">Tag<input name="tag" required pattern="[A-Za-z0-9]{2,5}" maxlength="5" value="${team.tag || ''}" placeholder="ZGS" class="upper"></label>
    </div>
    <label>About the team <span class="muted">(optional)</span><textarea name="description" maxlength="500" rows="3" placeholder="Region, schedule, recruiting…">${team.description || ''}</textarea></label>
    <button class="btn primary">${team.id ? 'Save changes' : 'Create team'}</button>
  </form>`;
}

module.exports = (r) => {
  r.get('/teams', (ctx) => {
    const q = (ctx.query.get('q') || '').trim().slice(0, 40);
    const list = teams.listTeams({ q, limit: 200 });
    const mine = ctx.user ? teams.teamOfUser(ctx.user.id) : null;
    ctx.render({
      title: 'Teams',
      body: html`<section class="wrap section">
        <div class="section-head"><h1 class="display">Teams</h1>
          <div class="btn-row">
            <form class="search" method="get"><input name="q" value="${q}" placeholder="Search teams" aria-label="Search teams"><button class="btn ghost sm">Search</button></form>
            ${ctx.user && !mine ? html`<a href="/teams/new" class="btn primary sm">Create team</a>` : ''}
          </div></div>
        ${list.length ? html`<div class="grid teams-grid">${list.map(teamCard)}</div>`
          : ui.empty('No teams yet', 'Teams appear here once captains create them.', ctx.user && !mine ? html`<a class="btn primary" href="/teams/new">Create the first team</a>` : '')}
      </section>`,
    });
  });

  r.get('/teams/new', (ctx) => {
    if (!auth.requireUser(ctx)) return;
    const mine = teams.teamOfUser(ctx.user.id);
    if (mine) return ctx.flashRedirect(`/teams/${mine.slug}`, 'You are already on a team.', 'info');
    ctx.render({
      title: 'Create team',
      body: html`<section class="wrap narrow section">
        <h1 class="display-sm">Create a team</h1>
        <p class="lead">You'll be captain. Invite up to ${config.maxRoster - 1} more players by their Meta username.</p>
        <div class="panel">${teamForm(ctx, {}, '/teams')}</div>
      </section>`,
    });
  });

  r.post('/teams', (ctx) => {
    auth.requireUser(ctx);
    const t = teams.createTeam(ctx.user, ctx.body);
    ctx.flashRedirect(`/teams/${t.slug}`, `${t.name} created. Now invite your players.`);
  });

  r.get('/teams/:slug', (ctx) => {
    const team = teams.getTeam(ctx.params.slug);
    if (!team || /^\d+$/.test(ctx.params.slug)) throw new HttpError(404, 'Team not found');
    const roster = teams.members(team.id);
    const history = teams.teamHistory(team.id);
    const u = ctx.user;
    const canManage = !!u && !team.disbanded_at && (u.id === team.captain_id || auth.isAdmin(u));
    const isMember = !!u && roster.some((m) => m.id === u.id);
    const pending = canManage ? teams.pendingInvitesForTeam(team.id) : [];
    const locked = teams.lockingTournament(team.id);
    const editing = canManage && ctx.query.get('edit') === '1';
    const full = roster.length >= config.maxRoster;
    const titles = history.filter((h) => h.placement === 1).length;

    ctx.render({
      title: team.name,
      body: html`<section class="wrap section">
        <div class="crumbs"><a href="/teams">Teams</a></div>
        <div class="team-head panel">
          <span class="team-badge xl">${team.tag}</span>
          <div class="grow">
            <h1 class="display-sm">${team.name}</h1>
            ${team.disbanded_at ? html`<p class="pill phase-cancelled">Disbanded</p>` : ''}
            ${team.description ? html`<p class="muted">${team.description}</p>` : ''}
          </div>
          <dl class="profile-stats">
            <div><dt>Roster</dt><dd>${roster.length}/${config.maxRoster}</dd></div>
            <div><dt>Events</dt><dd>${history.length}</dd></div>
            <div><dt>Titles</dt><dd class="${titles ? 'violet' : ''}">${titles}</dd></div>
          </dl>
        </div>
        ${locked ? html`<div class="flash info">Roster locked — competing in <a href="/tournaments/${locked.slug}">${locked.name}</a>.</div>` : ''}

        <div class="cols">
          <div>
            <h2 class="group-title">Roster</h2>
            <ul class="roster">
              ${roster.map((m) => html`<li>
                <a href="/players/${m.id}" class="player-link">${ui.avatar(m.alias)}<span><b>${m.alias}</b>${m.is_captain ? html`<span class="cap">Captain</span>` : ''}<small class="muted">Joined ${ui.time(m.joined_at, 'date')}</small></span></a>
                ${canManage && !m.is_captain ? html`<div class="btn-row">
                  <form method="post" action="/teams/${team.id}/captain" data-confirm="Make ${m.alias} captain? You'll lose captain controls.">${csrf(ctx)}<input type="hidden" name="user_id" value="${m.id}"><button class="btn ghost xs">Make captain</button></form>
                  <form method="post" action="/teams/${team.id}/kick" data-confirm="Remove ${m.alias} from ${team.name}?">${csrf(ctx)}<input type="hidden" name="user_id" value="${m.id}"><button class="btn danger xs" ${locked ? 'disabled' : ''}>Remove</button></form>
                </div>` : ''}
              </li>`)}
              ${Array.from({ length: Math.max(0, config.maxRoster - roster.length) }, () => html`<li class="slot-empty"><span class="avatar ghost">+</span><span class="muted">Open slot</span></li>`)}
            </ul>
            ${isMember && u.id !== team.captain_id ? html`<form method="post" action="/teams/leave" data-confirm="Leave ${team.name}?">${csrf(ctx)}<button class="btn ghost sm" ${locked ? 'disabled' : ''}>Leave team</button></form>` : ''}
          </div>

          <div>
            ${canManage ? html`
              <h2 class="group-title">Invite players</h2>
              <div class="panel">
                ${full ? html`<p class="muted">Roster is full (${config.maxRoster}/${config.maxRoster}).</p>` : html`
                <form method="post" action="/teams/${team.id}/invite" class="form invite-form">
                  ${csrf(ctx)}
                  <label>Meta username<input name="alias" required maxlength="64" autocomplete="off" list="player-suggest" data-player-search placeholder="Their exact Meta username"></label>
                  <datalist id="player-suggest"></datalist>
                  <button class="btn primary" ${locked ? 'disabled' : ''}>Send invite</button>
                  <p class="muted small">Players must have logged in to OD Team Series once before they can be invited.</p>
                </form>`}
                ${pending.length ? html`<h3 class="mini-title">Pending</h3><ul class="pending">${pending.map((i) => html`<li>
                  <span>${i.alias} <small class="muted">${ui.time(i.created_at, 'relative')}</small></span>
                  <form method="post" action="/invites/${i.id}/revoke">${csrf(ctx)}<button class="btn ghost xs">Revoke</button></form></li>`)}</ul>` : ''}
              </div>
              <h2 class="group-title">Team settings</h2>
              <div class="panel">
                ${editing ? teamForm(ctx, team, `/teams/${team.id}/edit`) : html`<a class="btn ghost sm" href="?edit=1">Edit name, tag & description</a>`}
                <details class="danger-zone"><summary>Disband team</summary>
                  <p class="muted small">Removes everyone, withdraws from upcoming tournaments and frees the name. Results history is kept.</p>
                  <form method="post" action="/teams/${team.id}/disband" data-confirm="Disband ${team.name}? This cannot be undone.">${csrf(ctx)}<button class="btn danger sm" ${locked ? 'disabled' : ''}>Disband ${team.name}</button></form>
                </details>
              </div>` : ''}
            <h2 class="group-title">Tournament history</h2>
            ${history.length ? html`<ul class="history">${history.map((h) => html`<li>
              <a href="/tournaments/${h.tournament_slug}">${h.tournament_name}</a>
              ${h.placement ? ui.placement(h.placement) : h.tournament_status === 'in_progress' ? html`<span class="pill phase-live"><i class="dot"></i>Live</span>` : html`<span class="muted small">Registered</span>`}
            </li>`)}</ul>` : html`<p class="muted">No tournaments yet.</p>`}
          </div>
        </div>
      </section>`,
    });
  });

  r.post('/teams/:id/edit', (ctx) => {
    auth.requireUser(ctx);
    const t = teams.updateTeam(ctx.user, int(ctx.params.id), ctx.body);
    ctx.flashRedirect(`/teams/${t.slug}`, 'Team updated.');
  });
  r.post('/teams/:id/invite', (ctx) => {
    auth.requireUser(ctx);
    const target = teams.invite(ctx.user, int(ctx.params.id), ctx.body.alias);
    ctx.flashBack(`Invite sent to ${target.alias}.`);
  });
  r.post('/invites/:id/revoke', (ctx) => {
    auth.requireUser(ctx);
    teams.revokeInvite(ctx.user, int(ctx.params.id));
    ctx.flashBack('Invite revoked.');
  });
  r.post('/teams/:id/kick', (ctx) => {
    auth.requireUser(ctx);
    teams.removeMember(ctx.user, int(ctx.params.id), int(ctx.body.user_id));
    ctx.flashBack('Player removed.');
  });
  r.post('/teams/:id/captain', (ctx) => {
    auth.requireUser(ctx);
    teams.transferCaptain(ctx.user, int(ctx.params.id), int(ctx.body.user_id));
    ctx.flashBack('Captain changed.');
  });
  r.post('/teams/:id/disband', (ctx) => {
    auth.requireUser(ctx);
    teams.disband(ctx.user, int(ctx.params.id));
    ctx.flashRedirect('/teams', 'Team disbanded.');
  });
  r.post('/teams/leave', (ctx) => {
    auth.requireUser(ctx);
    const t = teams.leaveTeam(ctx.user);
    ctx.flashRedirect(`/teams/${t.slug}`, `You left ${t.name}.`);
  });
};
