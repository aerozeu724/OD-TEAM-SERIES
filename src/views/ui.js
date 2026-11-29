'use strict';
const { html } = require('../util');
const B = require('../services/bracket');

const time = (iso, fmt = 'datetime') => iso
  ? html`<time datetime="${iso}" data-fmt="${fmt}">${iso.slice(0, 16).replace('T', ' ')} UTC</time>`
  : html`<span class="muted">TBA</span>`;

const PHASE_LABEL = {
  draft: 'Draft', upcoming: 'Registration soon', open: 'Registration open', full: 'Full',
  closed: 'Registration closed', live: 'Live', completed: 'Completed', cancelled: 'Cancelled',
};
const phasePill = (phase) => html`<span class="pill phase-${phase}">${phase === 'live' ? html`<i class="dot"></i>` : ''}${PHASE_LABEL[phase] || phase}</span>`;

const teamTag = (tag) => html`<span class="tag">${tag}</span>`;

function teamLink(name, slug, tag) {
  if (!name) return html`<span class="muted">TBD</span>`;
  return html`<a href="/teams/${slug}" class="team-link">${tag ? teamTag(tag) : ''}${name}</a>`;
}

const avatar = (alias, size = '') => html`<span class="avatar ${size}">${String(alias || '?').slice(0, 1).toUpperCase()}</span>`;

const placement = (p) => p ? html`<span class="place place-${p <= 3 ? p : 'x'}">${B.placementLabel(p)}</span>` : '';

function tournamentCard(t) {
  return html`
  <a class="t-card phase-${t.phase}" href="/tournaments/${t.slug}">
    <div class="t-card-top">${phasePill(t.phase)}<span class="muted small">${t.team_count}/${t.max_teams} teams</span></div>
    <h3>${t.name}</h3>
    ${t.summary ? html`<p class="muted">${t.summary}</p>` : ''}
    <dl class="t-meta">
      <div><dt>Starts</dt><dd>${time(t.starts_at)}</dd></div>
      <div><dt>Format</dt><dd>Single elim · Bo${t.best_of}</dd></div>
      ${t.prize ? html`<div><dt>Prize</dt><dd>${t.prize}</dd></div>` : ''}
      ${t.champion ? html`<div><dt>Champion</dt><dd class="violet">${t.champion}</dd></div>` : ''}
    </dl>
  </a>`;
}

function empty(title, text, action = '') {
  return html`<div class="empty"><img src="/img/robot.png" alt="" width="120"><h3>${title}</h3><p class="muted">${text}</p>${action}</div>`;
}

/** Bracket: columns per round, match cards linked to /matches/:id. */
function bracket(matches, { highlightTeamId = null } = {}) {
  if (!matches.length) return '';
  const rounds = Math.max(...matches.map((m) => m.round));
  const cols = [];
  for (let r = 1; r <= rounds; r++) {
    const ms = matches.filter((m) => m.round === r);
    cols.push(html`
      <div class="b-round">
        <div class="b-round-title">${B.roundName(r, rounds)}<small>Bo${ms[0].best_of}</small></div>
        <div class="b-round-matches">
          ${ms.map((m) => bracketMatch(m, highlightTeamId))}
        </div>
      </div>`);
  }
  return html`<div class="bracket-scroll"><div class="bracket">${cols}</div></div>`;
}

function bracketMatch(m, hl) {
  const row = (slot) => {
    const id = m[`team${slot}_id`], name = m[`team${slot}_name`], tag = m[`team${slot}_tag`];
    const seed = m[`seed${slot}`], score = m[`team${slot}_score`];
    const won = m.winner_id && m.winner_id === id, lost = m.winner_id && id && m.winner_id !== id;
    const isBye = m.status === 'bye' && !id;
    return html`<div class="b-team ${won ? 'won' : ''} ${lost ? 'lost' : ''} ${hl && id === hl ? 'hl' : ''}">
      <span class="b-seed">${m.round === 1 && seed ? seed : ''}</span>
      <span class="b-name">${isBye ? html`<em class="muted">Bye</em>` : name ? html`${tag ? html`<b>${tag}</b> ` : ''}${name}` : html`<em class="muted">TBD</em>`}</span>
      <span class="b-score">${score ?? ''}</span>
    </div>`;
  };
  const status = { reported: 'Awaiting confirmation', disputed: 'Disputed', ready: 'Ready' }[m.status];
  return html`<div class="b-slot"><a class="b-match status-${m.status}" href="/matches/${m.id}">
    ${row(1)}${row(2)}
    ${status ? html`<span class="b-flag">${status}</span>` : ''}
  </a></div>`;
}

module.exports = { time, phasePill, teamTag, teamLink, avatar, placement, tournamentCard, empty, bracket, PHASE_LABEL };
