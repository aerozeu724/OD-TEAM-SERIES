'use strict';
const T = require('../services/tournaments');
const B = require('../services/bracket');
const { html, int } = require('../util');
const { HttpError } = require('../http');
const { csrf } = require('../views/layout');
const ui = require('../views/ui');
const auth = require('../auth');

const STATUS_TEXT = {
  pending: 'Waiting for previous matches',
  ready: 'Ready to play',
  reported: 'Result reported — awaiting confirmation',
  disputed: 'Disputed — an admin will review',
  completed: 'Final',
  bye: 'Bye — team advanced automatically',
};

function scoreForm(ctx, m, action, label, cls = 'primary') {
  const need = B.winsNeeded(m.best_of);
  return html`<form method="post" action="${action}" class="score-form">
    ${csrf(ctx)}
    <label><span>${m.team1_tag || m.team1_name}</span><input type="number" name="team1_score" min="0" max="${need}" required inputmode="numeric" value="${m.team1_score ?? ''}"></label>
    <span class="dash">–</span>
    <label><span>${m.team2_tag || m.team2_name}</span><input type="number" name="team2_score" min="0" max="${need}" required inputmode="numeric" value="${m.team2_score ?? ''}"></label>
    <button class="btn ${cls}">${label}</button>
  </form>`;
}

module.exports = (r) => {
  r.post('/tournaments/:id/register', (ctx) => {
    auth.requireUser(ctx);
    const team = T.registerTeam(ctx.user, int(ctx.params.id));
    ctx.flashBack(`${team.name} is registered. Good luck!`);
  });
  r.post('/tournaments/:id/withdraw', (ctx) => {
    auth.requireUser(ctx);
    T.withdrawTeam(ctx.user, int(ctx.params.id));
    ctx.flashBack('Your team has been withdrawn.');
  });

  r.get('/matches/:id', (ctx) => {
    const m = T.getMatch(int(ctx.params.id, 0));
    if (!m) throw new HttpError(404, 'Match not found');
    const t = T.getTournament(m.tournament_id);
    const rounds = T.totalRounds(t.id);
    const u = ctx.user;
    const side = u ? (u.id === m.team1_captain ? 1 : u.id === m.team2_captain ? 2 : 0) : 0;
    const myTeamId = side === 1 ? m.team1_id : side === 2 ? m.team2_id : null;
    const admin = auth.isAdmin(u);
    const need = B.winsNeeded(m.best_of);

    let actions = '';
    if (side && m.status === 'ready') {
      actions = html`<div class="panel"><h3>Report result</h3><p class="muted small">Enter games won. Best-of-${m.best_of}: the winner needs ${need}. The other captain must confirm before the winner advances.</p>${scoreForm(ctx, m, `/matches/${m.id}/report`, 'Submit result')}</div>`;
    } else if (side && m.status === 'reported' && m.reported_by_team === myTeamId) {
      actions = html`<div class="panel"><h3>Waiting for the other captain</h3><p class="muted small">You can correct your report until they confirm.</p>${scoreForm(ctx, m, `/matches/${m.id}/report`, 'Update result', 'ghost')}</div>`;
    } else if (side && m.status === 'reported') {
      actions = html`<div class="panel"><h3>Confirm the result</h3>
        <p>The other captain reported <b>${m.team1_name} ${m.team1_score} – ${m.team2_score} ${m.team2_name}</b>. Is that correct?</p>
        <div class="btn-row">
          <form method="post" action="/matches/${m.id}/confirm">${csrf(ctx)}<button class="btn primary">Confirm result</button></form>
          <form method="post" action="/matches/${m.id}/dispute" data-confirm="Dispute this result? An admin will decide the outcome.">${csrf(ctx)}<button class="btn danger">Dispute</button></form>
        </div></div>`;
    } else if (side && m.status === 'disputed') {
      actions = html`<div class="panel"><p>This result is disputed. A tournament admin will review it — have your evidence (screenshots / clips) ready.</p></div>`;
    }
    let adminPanel = '';
    if (admin && m.team1_id && m.team2_id && t.status !== 'cancelled') {
      adminPanel = html`<div class="panel admin-panel"><h3>Admin</h3>
        ${scoreForm(ctx, m, `/admin/matches/${m.id}/result`, m.status === 'completed' ? 'Override result' : 'Set final result')}
        ${['completed', 'reported', 'disputed'].includes(m.status) ? html`<form method="post" action="/admin/matches/${m.id}/reset" data-confirm="Reset this match result?">${csrf(ctx)}<button class="btn ghost sm">Reset match</button></form>` : ''}
      </div>`;
    }

    const side1 = (n) => {
      const id = m[`team${n}_id`], name = m[`team${n}_name`];
      const won = m.winner_id && m.winner_id === id;
      return html`<div class="vs-team ${won ? 'won' : ''} ${m.winner_id && !won ? 'lost' : ''}">
        ${name ? html`<span class="team-badge lg">${m[`team${n}_tag`]}</span><a href="/teams/${m[`team${n}_slug`]}" class="vs-name">${name}</a>` : html`<span class="team-badge lg ghost">?</span><span class="vs-name muted">${m.status === 'bye' ? 'Bye' : 'TBD'}</span>`}
        ${m[`seed${n}`] ? html`<small class="muted">Seed ${m[`seed${n}`]}</small>` : ''}
      </div>`;
    };

    ctx.render({
      title: `${m.team1_name || 'TBD'} vs ${m.team2_name || 'TBD'}`,
      body: html`<section class="wrap narrow section">
        <div class="crumbs"><a href="/tournaments/${t.slug}?tab=bracket">${t.name}</a> / ${B.roundName(m.round, rounds)}</div>
        <div class="vs panel">
          ${side1(1)}
          <div class="vs-mid">
            ${m.team1_score !== null && m.team1_score !== undefined ? html`<div class="vs-score">${m.team1_score}<span>:</span>${m.team2_score}</div>` : html`<div class="vs-score muted">VS</div>`}
            <span class="pill status-${m.status}">${STATUS_TEXT[m.status]}</span>
            <small class="muted">Best of ${m.best_of}</small>
          </div>
          ${side1(2)}
        </div>
        ${actions}${adminPanel}
      </section>`,
    });
  });

  const scores = (b) => [Number(b.team1_score), Number(b.team2_score)];
  r.post('/matches/:id/report', (ctx) => {
    auth.requireUser(ctx);
    const [a, b] = scores(ctx.body);
    const res = T.reportResult(ctx.user, int(ctx.params.id), a, b);
    ctx.flashBack({ reported: 'Result submitted. Waiting for the other captain to confirm.', confirmed: 'Both captains agree — result confirmed and the winner advances.', disputed: 'Your score differs from the other report. The match is now disputed for an admin to resolve.' }[res], res === 'disputed' ? 'info' : 'success');
  });
  r.post('/matches/:id/confirm', (ctx) => {
    auth.requireUser(ctx);
    T.confirmResult(ctx.user, int(ctx.params.id));
    ctx.flashBack('Result confirmed. The winner has advanced.');
  });
  r.post('/matches/:id/dispute', (ctx) => {
    auth.requireUser(ctx);
    T.disputeResult(ctx.user, int(ctx.params.id));
    ctx.flashBack('Result disputed. An admin has been flagged.', 'info');
  });
};
