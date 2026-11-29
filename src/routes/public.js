'use strict';
const db = require('../db');
const config = require('../config');
const T = require('../services/tournaments');
const teams = require('../services/teams');
const B = require('../services/bracket');
const { html, markdown, int } = require('../util');
const { HttpError } = require('../http');
const { csrf } = require('../views/layout');
const ui = require('../views/ui');
const auth = require('../auth');

const d = () => db.get();

module.exports = (r) => {
  // ---------- Home ----------
  r.get('/', (ctx) => {
    const list = T.listTournaments();
    const active = list.filter((t) => ['live', 'open', 'upcoming', 'full', 'closed'].includes(t.phase));
    const past = list.filter((t) => t.phase === 'completed').slice(0, 3);
    const featured = active[0];
    const stats = d().prepare(`SELECT
      (SELECT COUNT(*) FROM users) AS players,
      (SELECT COUNT(*) FROM teams WHERE disbanded_at IS NULL) AS teams,
      (SELECT COUNT(*) FROM tournaments WHERE status IN ('in_progress','completed')) AS tournaments`).get();
    const topTeams = teams.listTeams({ limit: 6 });
    const myTeam = ctx.user ? teams.teamOfUser(ctx.user.id) : null;

    ctx.render({
      body: html`
      <section class="hero">
        <div class="hero-bg"></div>
        <div class="wrap hero-inner">
          <div class="hero-lockup" aria-label="OD Team Series">
            <span class="l1">OD</span><span class="l2">TEAM</span><span class="l3">SERIES</span>
            <img src="/img/robot.png" alt="" class="hero-robot">
          </div>
          <div class="hero-copy">
            <p class="eyebrow">Orion Drift · Competitive 6-stack tournaments</p>
            <p class="lead">Build your squad, register for official OD Team Series events and fight your way up the bracket — results, rosters and history all in one place.</p>
            <div class="hero-cta">
              ${featured ? html`<a href="/tournaments/${featured.slug}" class="btn primary lg">${featured.phase === 'live' ? 'Watch live bracket' : 'View next tournament'}</a>`
                : html`<a href="/tournaments" class="btn primary lg">Browse tournaments</a>`}
              ${!ctx.user ? html`<a href="/login" class="btn ghost lg">Log in with Meta</a>`
                : myTeam ? html`<a href="/teams/${myTeam.slug}" class="btn ghost lg">My team</a>`
                : html`<a href="/teams/new" class="btn ghost lg">Create a team</a>`}
            </div>
            <dl class="hero-stats">
              <div><dt>Players</dt><dd>${stats.players}</dd></div>
              <div><dt>Teams</dt><dd>${stats.teams}</dd></div>
              <div><dt>Events played</dt><dd>${stats.tournaments}</dd></div>
            </dl>
          </div>
        </div>
      </section>

      <section class="wrap section">
        <div class="section-head"><h2 class="display-sm">Tournaments</h2><a href="/tournaments" class="link-arrow">All tournaments</a></div>
        ${active.length ? html`<div class="grid cards">${active.slice(0, 6).map(ui.tournamentCard)}</div>`
          : ui.empty('No tournaments scheduled', 'New events are announced here first. Get your team ready.')}
      </section>

      <section class="wrap section how">
        <h2 class="display-sm">How it works</h2>
        <ol class="steps">
          <li><b>01</b><h3>Log in with Meta</h3><p>Your Meta Quest username is your identity — no extra accounts.</p></li>
          <li><b>02</b><h3>Build your roster</h3><p>Create a team, become captain and invite up to ${config.maxRoster} players.</p></li>
          <li><b>03</b><h3>Register</h3><p>Captains sign the team up while registration is open.</p></li>
          <li><b>04</b><h3>Compete</h3><p>Brackets generate automatically. Captains report, opponents confirm, winners advance.</p></li>
        </ol>
      </section>

      ${topTeams.length ? html`
      <section class="wrap section">
        <div class="section-head"><h2 class="display-sm">Teams</h2><a href="/teams" class="link-arrow">All teams</a></div>
        <div class="grid teams-grid">${topTeams.map(teamCard)}</div>
      </section>` : ''}

      ${past.length ? html`
      <section class="wrap section">
        <div class="section-head"><h2 class="display-sm">Recent results</h2></div>
        <div class="grid cards">${past.map(ui.tournamentCard)}</div>
      </section>` : ''}
      `,
    });
  });

  // ---------- Tournaments ----------
  r.get('/tournaments', (ctx) => {
    const list = T.listTournaments();
    const groups = [
      ['Live now', list.filter((t) => t.phase === 'live')],
      ['Open & upcoming', list.filter((t) => ['open', 'upcoming', 'full', 'closed'].includes(t.phase))],
      ['Completed', list.filter((t) => t.phase === 'completed')],
    ];
    ctx.render({
      title: 'Tournaments',
      body: html`<section class="wrap section">
        <h1 class="display">Tournaments</h1>
        ${list.length ? groups.filter(([, l]) => l.length).map(([label, l]) => html`
          <h2 class="group-title">${label}</h2><div class="grid cards">${l.map(ui.tournamentCard)}</div>`)
          : ui.empty('No tournaments yet', 'Check back soon — admins publish new events here.')}
      </section>`,
    });
  });

  r.get('/tournaments/:slug', (ctx) => {
    const t = T.getTournament(ctx.params.slug);
    if (!t || (t.status === 'draft' && !auth.isAdmin(ctx.user))) throw new HttpError(404, 'Tournament not found');
    const phase = T.phase(t);
    const regs = T.registrations(t.id).filter((x) => ['registered', 'confirmed'].includes(x.status));
    const ms = T.matches(t.id);
    const tab = ctx.query.get('tab') || (ms.length ? 'bracket' : 'overview');
    const myTeam = ctx.user ? teams.teamOfUser(ctx.user.id) : null;
    const myReg = myTeam ? regs.find((x) => x.team_id === myTeam.id) : null;
    const champion = regs.find((x) => x.placement === 1);
    const myMatch = myTeam ? ms.find((m) => ['ready', 'reported', 'disputed'].includes(m.status) && (m.team1_id === myTeam.id || m.team2_id === myTeam.id)) : null;

    const tabs = [['overview', 'Overview'], ['teams', `Teams (${regs.length})`], ...(ms.length ? [['bracket', 'Bracket']] : []), ['rules', 'Rules']];
    let content;
    if (tab === 'bracket' && ms.length) content = html`${ui.bracket(ms, { highlightTeamId: myTeam?.id })}<p class="muted small">Click a match for details${myTeam ? ' and to report results' : ''}.</p>`;
    else if (tab === 'teams') content = regs.length ? html`<div class="reg-list">${regs.map((x) => html`
        <a class="reg-row" href="/teams/${x.team_slug}">
          <span class="reg-seed">${x.seed ? `#${x.seed}` : ''}</span>${ui.teamTag(x.team_tag)}<b>${x.team_name}</b>
          <span class="muted small">${x.member_count} players</span>${ui.placement(x.placement)}
        </a>`)}</div>` : ui.empty('No teams yet', 'Be the first team to register.');
    else if (tab === 'rules') content = html`<div class="prose">${t.rules ? markdown(t.rules) : html`<p class="muted">Rules will be posted before the event.</p>`}</div>`;
    else content = html`<div class="prose">${t.description ? markdown(t.description) : html`<p class="muted">More details coming soon.</p>`}</div>`;

    ctx.render({
      title: t.name,
      description: t.summary,
      wide: tab === 'bracket',
      body: html`
      <section class="t-hero">
        <div class="wrap">
          <div class="crumbs"><a href="/tournaments">Tournaments</a></div>
          <div class="t-hero-row">
            <div>
              ${ui.phasePill(phase)}
              <h1 class="display">${t.name}</h1>
              ${t.summary ? html`<p class="lead">${t.summary}</p>` : ''}
            </div>
            ${champion ? html`<div class="champ"><small>Champion</small><a href="/teams/${champion.team_slug}">${ui.teamTag(champion.team_tag)} ${champion.team_name}</a></div>` : ''}
          </div>
          <dl class="t-facts">
            <div><dt>Registration ${phase === 'upcoming' ? 'opens' : 'closes'}</dt><dd>${ui.time(phase === 'upcoming' ? t.registration_opens_at : t.registration_closes_at)}${['open', 'upcoming', 'full'].includes(phase) ? html` <span class="countdown" data-countdown="${phase === 'upcoming' ? t.registration_opens_at : t.registration_closes_at}"></span>` : ''}</dd></div>
            <div><dt>Starts</dt><dd>${ui.time(t.starts_at)}</dd></div>
            <div><dt>Teams</dt><dd>${regs.length} / ${t.max_teams}</dd></div>
            <div><dt>Format</dt><dd>Single elimination · Bo${t.best_of}, Final Bo${t.final_best_of}</dd></div>
            <div><dt>Roster</dt><dd>${t.min_roster}–${config.maxRoster} players</dd></div>
            ${t.game_mode ? html`<div><dt>Mode</dt><dd>${t.game_mode}</dd></div>` : ''}
            ${t.prize ? html`<div><dt>Prize</dt><dd class="violet">${t.prize}</dd></div>` : ''}
          </dl>
          ${actionBox(ctx, t, phase, myTeam, myReg, myMatch)}
          ${auth.isAdmin(ctx.user) ? html`<a class="btn ghost sm admin-edit" href="/admin/tournaments/${t.id}">Manage tournament</a>` : ''}
        </div>
      </section>
      <section class="${tab === 'bracket' ? 'wrap-wide' : 'wrap'} section">
        <nav class="tabs">${tabs.map(([k, l]) => html`<a href="?tab=${k}" class="${tab === k ? 'active' : ''}">${l}</a>`)}</nav>
        ${content}
      </section>`,
    });
  });

  // ---------- Invites ----------
  r.get('/invites', (ctx) => {
    if (!auth.requireUser(ctx)) return;
    const invites = teams.pendingInvitesForUser(ctx.user.id);
    const current = teams.teamOfUser(ctx.user.id);
    ctx.render({
      title: 'Invites',
      body: html`<section class="wrap narrow section">
        <h1 class="display-sm">Team invites</h1>
        ${current ? html`<p class="flash info">You're on <a href="/teams/${current.slug}">${current.name}</a>. You must leave it before accepting another invite.</p>` : ''}
        ${invites.length ? html`<div class="stack">${invites.map((i) => html`
          <div class="panel invite-row">
            <div>${ui.teamTag(i.team_tag)} <a href="/teams/${i.team_slug}"><b>${i.team_name}</b></a>
              <div class="muted small">Invited by ${i.inviter} · ${ui.time(i.created_at, 'relative')}</div></div>
            <div class="btn-row">
              <form method="post" action="/invites/${i.id}/accept">${csrf(ctx)}<button class="btn primary sm" ${current ? 'disabled' : ''}>Accept</button></form>
              <form method="post" action="/invites/${i.id}/decline">${csrf(ctx)}<button class="btn ghost sm">Decline</button></form>
            </div>
          </div>`)}</div>`
        : ui.empty('No pending invites', 'When a captain invites you, it shows up here. Share your Meta username with them.')}
      </section>`,
    });
  });
  r.post('/invites/:id/accept', (ctx) => {
    auth.requireUser(ctx);
    const { team } = teams.respondInvite(ctx.user, int(ctx.params.id), true);
    ctx.flashRedirect(`/teams/${team.slug}`, `Welcome to ${team.name}!`);
  });
  r.post('/invites/:id/decline', (ctx) => {
    auth.requireUser(ctx);
    teams.respondInvite(ctx.user, int(ctx.params.id), false);
    ctx.flashRedirect('/invites', 'Invite declined.');
  });

  // ---------- Players ----------
  r.get('/players', (ctx) => {
    const q = (ctx.query.get('q') || '').trim().slice(0, 40);
    const players = d().prepare(`
      SELECT u.id, u.alias, u.role, u.created_at, t.name AS team_name, t.slug AS team_slug, t.tag AS team_tag,
        (SELECT COUNT(*) FROM registration_players rp WHERE rp.user_id=u.id) AS events
      FROM users u LEFT JOIN team_members tm ON tm.user_id=u.id LEFT JOIN teams t ON t.id=tm.team_id
      WHERE u.banned=0 AND (?='' OR u.alias_lower LIKE ?) ORDER BY events DESC, u.alias_lower LIMIT 100`).all(q, `%${q.toLowerCase()}%`);
    ctx.render({
      title: 'Players',
      body: html`<section class="wrap section">
        <div class="section-head"><h1 class="display">Players</h1>
          <form class="search" method="get"><input name="q" value="${q}" placeholder="Search Meta usernames" aria-label="Search players"><button class="btn ghost sm">Search</button></form></div>
        ${players.length ? html`<div class="table-wrap"><table class="table">
          <thead><tr><th>Player</th><th>Team</th><th class="num">Events</th><th>Joined</th></tr></thead>
          <tbody>${players.map((p) => html`<tr>
            <td><a href="/players/${p.id}" class="player-link">${ui.avatar(p.alias, 'sm')}${p.alias}</a>${p.role !== 'player' ? html` <span class="role">${p.role}</span>` : ''}</td>
            <td>${p.team_name ? ui.teamLink(p.team_name, p.team_slug, p.team_tag) : html`<span class="muted">Free agent</span>`}</td>
            <td class="num">${p.events}</td><td>${ui.time(p.created_at, 'date')}</td></tr>`)}</tbody></table></div>`
        : ui.empty('No players found', q ? 'Try a different search.' : 'Players appear here after they log in with Meta.')}
      </section>`,
    });
  });

  r.get('/players/:id', (ctx) => {
    const p = d().prepare('SELECT * FROM users WHERE id=?').get(int(ctx.params.id, 0));
    if (!p) throw new HttpError(404, 'Player not found');
    const team = teams.teamOfUser(p.id);
    const history = T.playerHistory(p.id);
    const titles = history.filter((h) => h.placement === 1).length;
    const best = history.filter((h) => h.placement).reduce((a, h) => Math.min(a, h.placement), Infinity);
    const me = ctx.user && ctx.user.id === p.id;
    ctx.render({
      title: p.alias,
      body: html`<section class="wrap section">
        <div class="profile-head panel">
          ${ui.avatar(p.alias, 'xl')}
          <div class="profile-id">
            <p class="eyebrow">Meta username${p.role !== 'player' ? html` · <span class="role">${p.role}</span>` : ''}</p>
            <h1 class="display-sm">${p.alias}</h1>
            <p class="muted">${team ? html`${team.captain_id === p.id ? 'Captain of' : 'Plays for'} ${ui.teamLink(team.name, team.slug, team.tag)}` : 'Free agent'} · Joined ${ui.time(p.created_at, 'date')}</p>
          </div>
          <dl class="profile-stats">
            <div><dt>Events</dt><dd>${history.length}</dd></div>
            <div><dt>Titles</dt><dd class="${titles ? 'violet' : ''}">${titles}</dd></div>
            <div><dt>Best</dt><dd>${Number.isFinite(best) ? B.placementLabel(best) : '—'}</dd></div>
          </dl>
        </div>
        ${me && !team ? html`<div class="panel cta-row"><p>You're not on a team yet.</p><div class="btn-row"><a class="btn primary sm" href="/teams/new">Create a team</a><a class="btn ghost sm" href="/invites">View invites</a></div></div>` : ''}
        <h2 class="group-title">Tournament history</h2>
        ${history.length ? html`<div class="table-wrap"><table class="table">
          <thead><tr><th>Tournament</th><th>Team</th><th>Result</th><th>Date</th></tr></thead>
          <tbody>${history.map((h) => html`<tr>
            <td><a href="/tournaments/${h.tournament_slug}">${h.tournament_name}</a></td>
            <td>${ui.teamLink(h.team_name, h.team_slug, h.team_tag)}${h.was_captain ? html` <span class="muted small">(C)</span>` : ''}</td>
            <td>${h.placement ? ui.placement(h.placement) : h.tournament_status === 'in_progress' ? html`<span class="pill phase-live"><i class="dot"></i>In progress</span>` : '—'}</td>
            <td>${ui.time(h.completed_at || h.starts_at, 'date')}</td></tr>`)}</tbody></table></div>`
        : html`<p class="muted">No tournaments played yet.</p>`}
      </section>`,
    });
  });

  // JSON: username autocomplete for invites.
  r.get('/api/players', (ctx) => {
    if (!ctx.user) throw new HttpError(401, 'Log in first');
    const q = (ctx.query.get('q') || '').trim().toLowerCase().slice(0, 40);
    if (q.length < 2) return ctx.json([]);
    const rows = d().prepare(`SELECT u.alias, (tm.team_id IS NOT NULL) AS on_team FROM users u LEFT JOIN team_members tm ON tm.user_id=u.id
      WHERE u.banned=0 AND u.alias_lower LIKE ? ORDER BY (u.alias_lower = ?) DESC, length(u.alias) LIMIT 8`).all(`${q}%`, q);
    ctx.json(rows.map((x) => ({ alias: x.alias, onTeam: !!x.on_team })));
  });

  r.get('/privacy', (ctx) => ctx.render({
    title: 'Privacy',
    body: html`<section class="wrap narrow section prose">
      <h1 class="display-sm">Privacy</h1>
      <p>When you log in, Meta shares two things with OD Team Series: your <strong>Meta Quest username (alias)</strong> and an <strong>ID scoped to our organisation</strong>. We never see your password, email or friends.</p>
      <p>We store your username, that ID, your team memberships, invites and tournament results so the site works. Your username, team and results are public.</p>
      <p>We use a single essential cookie to keep you signed in. No ads or tracking.</p>
      <p>To delete your account and data, contact a tournament admin.</p>
    </section>`,
  }));
};

function teamCard(t) {
  return html`<a class="team-card" href="/teams/${t.slug}">
    <span class="team-badge">${t.tag}</span>
    <div><h3>${t.name}</h3><p class="muted small">${t.member_count}/${config.maxRoster} players · Capt. ${t.captain_alias}</p></div>
    ${t.titles ? html`<span class="titles" title="Titles">★ ${t.titles}</span>` : ''}
  </a>`;
}
module.exports.teamCard = teamCard;

function actionBox(ctx, t, phase, myTeam, myReg, myMatch) {
  const box = (inner) => html`<div class="action-box">${inner}</div>`;
  if (myMatch) {
    return box(html`<div><b>Your team has a match.</b><span class="muted"> ${myMatch.status === 'reported' ? 'A result is waiting for confirmation.' : myMatch.status === 'disputed' ? 'Disputed — an admin will resolve it.' : 'Play it and report the score.'}</span></div>
      <a class="btn primary" href="/matches/${myMatch.id}">Go to match</a>`);
  }
  if (!['open', 'full', 'upcoming'].includes(phase)) {
    if (myReg) return box(html`<div><b>${myTeam.name}</b> <span class="muted">is ${myReg.status === 'confirmed' ? 'competing' : 'registered'}${myReg.placement ? '' : '.'}</span> ${ui.placement(myReg.placement)}</div>`);
    return '';
  }
  if (!ctx.user) return box(html`<div><b>Want to compete?</b> <span class="muted">Log in with Meta, then create or join a team.</span></div><a class="btn primary" href="/login?next=/tournaments/${t.slug}">Log in</a>`);
  if (!myTeam) return box(html`<div><b>You're not on a team.</b> <span class="muted">Create one or ask a captain for an invite.</span></div><a class="btn primary" href="/teams/new">Create a team</a>`);
  const isCaptain = myTeam.captain_id === ctx.user.id;
  if (myReg) {
    return box(html`<div><b>${myTeam.name} is registered.</b> <span class="muted">Brackets generate automatically when registration closes.</span></div>
      ${isCaptain && phase !== 'upcoming' ? html`<form method="post" action="/tournaments/${t.id}/withdraw" data-confirm="Withdraw ${myTeam.name} from ${t.name}?">${csrf(ctx)}<button class="btn ghost">Withdraw</button></form>` : ''}`);
  }
  if (phase === 'upcoming') return box(html`<div><b>Registration opens soon.</b> <span class="muted">Make sure your roster has at least ${t.min_roster} players.</span></div>`);
  if (phase === 'full') return box(html`<div><b>This tournament is full.</b></div>`);
  if (!isCaptain) return box(html`<div><b>${myTeam.name} isn't registered yet.</b> <span class="muted">Only your captain can register the team.</span></div>`);
  const count = teams.memberCount(myTeam.id);
  if (count < t.min_roster) return box(html`<div><b>Need ${t.min_roster - count} more player${t.min_roster - count > 1 ? 's' : ''}.</b> <span class="muted">Teams need at least ${t.min_roster} to register.</span></div><a class="btn ghost" href="/teams/${myTeam.slug}">Invite players</a>`);
  return box(html`<div><b>Register ${myTeam.name}</b> <span class="muted">${count} players on roster.</span></div>
    <form method="post" action="/tournaments/${t.id}/register">${csrf(ctx)}<button class="btn primary">Register team</button></form>`);
}
