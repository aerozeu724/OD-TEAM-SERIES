'use strict';
const db = require('../db');
const { UserError } = require('../http');
const { str, int } = require('../util');
const { isAdmin, audit } = require('../auth');
const teams = require('./teams');
const B = require('./bracket');

const d = () => db.get();
const now = () => new Date().toISOString();
const NEEDS_ATTENTION = 'NEEDS_ATTENTION:';

// ---------- Reads ----------

function getTournament(idOrSlug) {
  const byId = typeof idOrSlug === 'number' || /^\d+$/.test(String(idOrSlug));
  return d().prepare(`SELECT * FROM tournaments WHERE ${byId ? 'id' : 'slug'} = ?`).get(idOrSlug) || null;
}

function registeredCount(tid) {
  return d().prepare("SELECT COUNT(*) AS n FROM registrations WHERE tournament_id=? AND status IN ('registered','confirmed')").get(tid).n;
}

/** Registration phase as seen by players. */
function registrationState(t, at = now()) {
  if (t.status === 'draft') return 'draft';
  if (t.status === 'cancelled') return 'cancelled';
  if (t.status !== 'published' || t.bracket_generated_at) return 'closed';
  if (t.registration_opens_at && at < t.registration_opens_at) return 'upcoming';
  if (at >= t.registration_closes_at) return 'closed';
  if (registeredCount(t.id) >= t.max_teams) return 'full';
  return 'open';
}

/** Display phase: draft | upcoming | open | full | closed | live | completed | cancelled */
function phase(t) {
  if (t.status === 'in_progress') return 'live';
  if (t.status === 'completed') return 'completed';
  return registrationState(t);
}

function listTournaments({ includeDrafts = false } = {}) {
  const rows = d().prepare(`
    SELECT t.*, (SELECT COUNT(*) FROM registrations r WHERE r.tournament_id=t.id AND r.status IN ('registered','confirmed')) AS team_count,
      (SELECT tm.name FROM registrations r JOIN teams tm ON tm.id=r.team_id WHERE r.tournament_id=t.id AND r.placement=1) AS champion
    FROM tournaments t ${includeDrafts ? '' : "WHERE t.status != 'draft'"}
    ORDER BY CASE t.status WHEN 'in_progress' THEN 0 WHEN 'published' THEN 1 WHEN 'draft' THEN 2 WHEN 'completed' THEN 3 ELSE 4 END,
      COALESCE(t.starts_at, t.registration_closes_at) ASC`).all();
  return rows.map((t) => ({ ...t, phase: phase(t) }));
}

function registrations(tid) {
  return d().prepare(`
    SELECT r.*, tm.name AS team_name, tm.tag AS team_tag, tm.slug AS team_slug, tm.disbanded_at,
      (SELECT COUNT(*) FROM team_members m WHERE m.team_id=tm.id) AS member_count
    FROM registrations r JOIN teams tm ON tm.id = r.team_id
    WHERE r.tournament_id = ? ORDER BY (r.seed IS NULL), r.seed, r.created_at`).all(tid);
}

function rosterSnapshot(registrationId) {
  return d().prepare('SELECT * FROM registration_players WHERE registration_id = ? ORDER BY was_captain DESC, alias_at_time').all(registrationId);
}

function matches(tid) {
  return d().prepare(`
    SELECT m.*, t1.name AS team1_name, t1.tag AS team1_tag, t1.slug AS team1_slug,
           t2.name AS team2_name, t2.tag AS team2_tag, t2.slug AS team2_slug
    FROM matches m LEFT JOIN teams t1 ON t1.id=m.team1_id LEFT JOIN teams t2 ON t2.id=m.team2_id
    WHERE m.tournament_id = ? ORDER BY m.round, m.position`).all(tid);
}

function getMatch(id) {
  return d().prepare(`
    SELECT m.*, t1.name AS team1_name, t1.tag AS team1_tag, t1.slug AS team1_slug, t1.captain_id AS team1_captain,
           t2.name AS team2_name, t2.tag AS team2_tag, t2.slug AS team2_slug, t2.captain_id AS team2_captain
    FROM matches m LEFT JOIN teams t1 ON t1.id=m.team1_id LEFT JOIN teams t2 ON t2.id=m.team2_id
    WHERE m.id = ?`).get(id) || null;
}

const totalRounds = (tid) => d().prepare('SELECT MAX(round) AS r FROM matches WHERE tournament_id=?').get(tid).r || 0;

// ---------- Admin: create / edit / publish ----------

function parseDate(v, label, required = false) {
  const s = str(v, 40);
  if (!s) { if (required) throw new UserError(`${label} is required.`); return null; }
  const dt = new Date(s);
  if (Number.isNaN(dt.getTime())) throw new UserError(`${label} is not a valid date.`);
  return dt.toISOString();
}

function validateTournament(input) {
  const f = {
    name: str(input.name, 80),
    summary: str(input.summary, 200),
    description: str(input.description, 10000),
    rules: str(input.rules, 20000),
    prize: str(input.prize, 120),
    game_mode: str(input.game_mode, 60),
    registration_opens_at: parseDate(input.registration_opens_at, 'Registration opens'),
    registration_closes_at: parseDate(input.registration_closes_at, 'Registration closes', true),
    starts_at: parseDate(input.starts_at, 'Start time'),
    max_teams: int(input.max_teams, 16),
    min_roster: int(input.min_roster, 4),
    best_of: int(input.best_of, 3),
    final_best_of: int(input.final_best_of, 5),
    seeding: ['random', 'registration', 'manual'].includes(input.seeding) ? input.seeding : 'random',
  };
  if (f.name.length < 3) throw new UserError('Tournament name must be at least 3 characters.');
  if (f.max_teams < 2 || f.max_teams > 128) throw new UserError('Max teams must be between 2 and 128.');
  if (f.min_roster < 1 || f.min_roster > 6) throw new UserError('Minimum roster must be between 1 and 6.');
  for (const k of ['best_of', 'final_best_of']) if (![1, 3, 5, 7].includes(f[k])) throw new UserError('Best-of must be 1, 3, 5 or 7.');
  if (f.registration_opens_at && f.registration_opens_at >= f.registration_closes_at) throw new UserError('Registration must open before it closes.');
  if (f.starts_at && f.starts_at < f.registration_closes_at) throw new UserError('The tournament cannot start before registration closes.');
  return f;
}

function createTournament(admin, input) {
  const f = validateTournament(input);
  const slug = teams.uniqueSlug(f.name, 'tournaments');
  const cols = Object.keys(f);
  const r = d().prepare(`INSERT INTO tournaments (${cols.join(',')}, slug, created_by) VALUES (${cols.map(() => '?').join(',')}, ?, ?)`)
    .run(...cols.map((c) => f[c]), slug, admin.id);
  audit(admin.id, 'tournament.create', f.name);
  return getTournament(Number(r.lastInsertRowid));
}

function updateTournament(admin, id, input) {
  const t = getTournament(id);
  if (!t) throw new UserError('Tournament not found.');
  const f = validateTournament(input);
  if (t.bracket_generated_at) {
    // Structure is fixed once the bracket exists; only presentational fields and best-of can change.
    for (const k of ['max_teams', 'min_roster', 'seeding', 'registration_opens_at', 'registration_closes_at']) f[k] = t[k];
  } else if (f.max_teams < registeredCount(t.id)) {
    throw new UserError('Max teams cannot be lower than the number of teams already registered.');
  }
  const slug = f.name === t.name ? t.slug : teams.uniqueSlug(f.name, 'tournaments', t.id);
  const cols = Object.keys(f);
  // Editing the deadline clears any "needs attention" flag so the scheduler retries.
  const notes = t.notes.startsWith(NEEDS_ATTENTION) && f.registration_closes_at !== t.registration_closes_at ? '' : t.notes;
  d().prepare(`UPDATE tournaments SET ${cols.map((c) => `${c}=?`).join(',')}, slug=?, notes=?, updated_at=? WHERE id=?`)
    .run(...cols.map((c) => f[c]), slug, notes, now(), t.id);
  // Best-of changes apply to matches not yet played.
  if (t.bracket_generated_at) {
    const rounds = totalRounds(t.id);
    d().prepare("UPDATE matches SET best_of = CASE WHEN round=? THEN ? ELSE ? END WHERE tournament_id=? AND status IN ('pending','ready')")
      .run(rounds, f.final_best_of, f.best_of, t.id);
  }
  audit(admin.id, 'tournament.update', `${t.id}: ${f.name}`);
  return getTournament(t.id);
}

function setStatus(admin, id, action) {
  const t = getTournament(id);
  if (!t) throw new UserError('Tournament not found.');
  const transitions = {
    publish: [['draft'], 'published'],
    unpublish: [['published'], 'draft'],
    cancel: [['draft', 'published', 'in_progress'], 'cancelled'],
    reopen: [['cancelled'], 'draft'],
  };
  const [from, to] = transitions[action] || [];
  if (!to || !from.includes(t.status)) throw new UserError(`Cannot ${action} a tournament that is ${t.status.replace('_', ' ')}.`);
  if (action === 'unpublish' && t.bracket_generated_at) throw new UserError('Reset the bracket before unpublishing.');
  if (action === 'reopen' && t.bracket_generated_at) throw new UserError('This tournament already had a bracket; create a new tournament instead.');
  d().prepare('UPDATE tournaments SET status=?, updated_at=? WHERE id=?').run(to, now(), t.id);
  audit(admin.id, `tournament.${action}`, t.name);
}

function deleteTournament(admin, id) {
  const t = getTournament(id);
  if (!t) throw new UserError('Tournament not found.');
  if (t.status !== 'draft' && t.status !== 'cancelled') throw new UserError('Only draft or cancelled tournaments can be deleted.');
  d().prepare('DELETE FROM tournaments WHERE id=?').run(t.id);
  audit(admin.id, 'tournament.delete', t.name);
}

// ---------- Team registration ----------

function captainTeam(user) {
  const team = teams.teamOfUser(user.id);
  if (!team) throw new UserError('You need to be on a team to register. Create one first.');
  if (team.captain_id !== user.id) throw new UserError('Only your team captain can register the team.');
  return team;
}

function registerTeam(user, tid) {
  return db.tx(d(), () => {
    const t = getTournament(tid);
    if (!t) throw new UserError('Tournament not found.');
    const state = registrationState(t);
    if (state === 'full') throw new UserError('This tournament is full.');
    if (state !== 'open') throw new UserError('Registration is not open for this tournament.');
    const team = captainTeam(user);
    const count = teams.memberCount(team.id);
    if (count < t.min_roster) throw new UserError(`${team.name} needs at least ${t.min_roster} players to register (you have ${count}).`);
    const existing = d().prepare('SELECT * FROM registrations WHERE tournament_id=? AND team_id=?').get(t.id, team.id);
    if (existing) {
      if (existing.status === 'registered') throw new UserError(`${team.name} is already registered.`);
      if (existing.status === 'removed') throw new UserError(`${team.name} was removed from this tournament by an admin.`);
      d().prepare("UPDATE registrations SET status='registered', registered_by=?, created_at=? WHERE id=?").run(user.id, now(), existing.id);
    } else {
      d().prepare('INSERT INTO registrations (tournament_id, team_id, registered_by) VALUES (?,?,?)').run(t.id, team.id, user.id);
    }
    audit(user.id, 'registration.create', `${team.name} -> ${t.name}`);
    return team;
  });
}

function withdrawTeam(user, tid) {
  const t = getTournament(tid);
  if (!t) throw new UserError('Tournament not found.');
  if (t.bracket_generated_at || t.status !== 'published') throw new UserError('Registration has closed; contact an admin to withdraw.');
  const team = captainTeam(user);
  const r = d().prepare("UPDATE registrations SET status='withdrawn' WHERE tournament_id=? AND team_id=? AND status='registered'").run(t.id, team.id);
  if (!r.changes) throw new UserError(`${team.name} is not registered.`);
  audit(user.id, 'registration.withdraw', `${team.name} <- ${t.name}`);
}

function adminRemoveRegistration(admin, regId) {
  const r = d().prepare('SELECT * FROM registrations WHERE id=?').get(regId);
  if (!r) throw new UserError('Registration not found.');
  const t = getTournament(r.tournament_id);
  if (t.bracket_generated_at) throw new UserError('Reset the bracket before removing teams.');
  d().prepare("UPDATE registrations SET status='removed' WHERE id=?").run(r.id);
  audit(admin.id, 'registration.remove', `reg ${r.id} from ${t.name}`);
}
function adminRestoreRegistration(admin, regId) {
  const r = d().prepare('SELECT * FROM registrations WHERE id=?').get(regId);
  if (!r) throw new UserError('Registration not found.');
  const t = getTournament(r.tournament_id);
  if (t.bracket_generated_at) throw new UserError('Reset the bracket before changing teams.');
  if (registeredCount(t.id) >= t.max_teams) throw new UserError('Tournament is full.');
  d().prepare("UPDATE registrations SET status='registered' WHERE id=?").run(r.id);
  audit(admin.id, 'registration.restore', `reg ${r.id} in ${t.name}`);
}

function setSeeds(admin, tid, seeds) {
  const t = getTournament(tid);
  if (!t || t.bracket_generated_at) throw new UserError('Seeds can only be changed before the bracket is generated.');
  const used = new Set();
  db.tx(d(), () => {
    for (const [regId, raw] of Object.entries(seeds || {})) {
      const s = int(raw, null);
      if (s !== null && (s < 1 || used.has(s))) throw new UserError('Seeds must be unique positive numbers.');
      if (s !== null) used.add(s);
      d().prepare('UPDATE registrations SET seed=? WHERE id=? AND tournament_id=?').run(s, int(regId), t.id);
    }
  });
  audit(admin.id, 'tournament.seeds', t.name);
}

// ---------- Bracket generation ----------

/**
 * Close registration, lock rosters and build the bracket. Safe to call repeatedly (idempotent).
 * Called automatically by the scheduler when registration_closes_at passes, or manually by an admin.
 */
function closeAndGenerate(tid, actor = null) {
  return db.tx(d(), () => {
    const t = getTournament(tid);
    if (!t) throw new UserError('Tournament not found.');
    if (t.bracket_generated_at) return { ok: true, already: true };
    if (t.status !== 'published') throw new UserError('Only published tournaments can generate a bracket.');

    // Mark teams that no longer meet requirements as ineligible.
    const regs = d().prepare(`
      SELECT r.*, tm.disbanded_at, tm.captain_id, (SELECT COUNT(*) FROM team_members m WHERE m.team_id=r.team_id) AS member_count
      FROM registrations r JOIN teams tm ON tm.id=r.team_id
      WHERE r.tournament_id=? AND r.status='registered' ORDER BY r.created_at`).all(t.id);
    const eligible = [];
    for (const r of regs) {
      if (r.disbanded_at || r.member_count < t.min_roster) {
        d().prepare("UPDATE registrations SET status='ineligible' WHERE id=?").run(r.id);
      } else eligible.push(r);
    }

    if (eligible.length < 2) {
      const msg = `${NEEDS_ATTENTION} only ${eligible.length} eligible team(s) when registration closed. Extend the deadline or cancel.`;
      d().prepare('UPDATE tournaments SET notes=?, updated_at=? WHERE id=?').run(msg, now(), t.id);
      // Restore ineligible teams' status so an extended deadline gives them another chance.
      d().prepare("UPDATE registrations SET status='registered' WHERE tournament_id=? AND status='ineligible'").run(t.id);
      audit(actor?.id, 'bracket.insufficient', t.name);
      return { ok: false, reason: msg };
    }

    // Seeding
    let ordered;
    if (t.seeding === 'registration') ordered = eligible;
    else if (t.seeding === 'manual') {
      const seeded = eligible.filter((r) => r.seed).sort((a, b) => a.seed - b.seed);
      ordered = [...seeded, ...B.shuffle(eligible.filter((r) => !r.seed))];
    } else ordered = B.shuffle(eligible);

    ordered.forEach((r, i) => {
      d().prepare("UPDATE registrations SET status='confirmed', seed=? WHERE id=?").run(i + 1, r.id);
      // Lock roster snapshot for history.
      for (const m of teams.members(r.team_id)) {
        d().prepare('INSERT OR REPLACE INTO registration_players (registration_id, user_id, alias_at_time, was_captain) VALUES (?,?,?,?)')
          .run(r.id, m.id, m.alias, m.is_captain ? 1 : 0);
      }
    });
    const teamBySeed = new Map(ordered.map((r, i) => [i + 1, r.team_id]));

    const plan = B.planSingleElimination(ordered.length);
    const idByKey = new Map();
    // Insert from the final backwards so next_match_id is known.
    for (const m of [...plan.matches].sort((a, b) => b.round - a.round)) {
      const nextId = m.nextRound ? idByKey.get(`${m.nextRound}:${m.nextPosition}`) : null;
      const bo = m.round === plan.rounds ? t.final_best_of : t.best_of;
      const res = d().prepare(`INSERT INTO matches (tournament_id, round, position, best_of, team1_id, team2_id, seed1, seed2, next_match_id, next_slot)
        VALUES (?,?,?,?,?,?,?,?,?,?)`).run(t.id, m.round, m.position, bo,
        m.seed1 ? teamBySeed.get(m.seed1) : null, m.seed2 ? teamBySeed.get(m.seed2) : null,
        m.seed1, m.seed2, nextId, m.nextSlot);
      idByKey.set(`${m.round}:${m.position}`, Number(res.lastInsertRowid));
    }
    d().prepare("UPDATE tournaments SET status='in_progress', bracket_generated_at=?, notes='', updated_at=? WHERE id=?").run(now(), now(), t.id);

    // Resolve byes, then mark playable matches ready.
    for (const m of d().prepare('SELECT * FROM matches WHERE tournament_id=? AND round=1').all(t.id)) {
      if (m.team1_id && m.team2_id) d().prepare("UPDATE matches SET status='ready' WHERE id=?").run(m.id);
      else {
        const winner = m.team1_id || m.team2_id;
        d().prepare("UPDATE matches SET status='bye', winner_id=?, completed_at=? WHERE id=?").run(winner, now(), m.id);
        advanceWinner(m.id);
      }
    }
    audit(actor?.id, 'bracket.generate', `${t.name}: ${ordered.length} teams, ${plan.rounds} rounds`);
    return { ok: true, teams: ordered.length, rounds: plan.rounds };
  });
}

function resetBracket(admin, tid) {
  const t = getTournament(tid);
  if (!t || !t.bracket_generated_at) throw new UserError('There is no bracket to reset.');
  db.tx(d(), () => {
    d().prepare('DELETE FROM matches WHERE tournament_id=?').run(t.id);
    d().prepare('DELETE FROM registration_players WHERE registration_id IN (SELECT id FROM registrations WHERE tournament_id=?)').run(t.id);
    d().prepare("UPDATE registrations SET status='registered', placement=NULL, seed=CASE WHEN ?='manual' THEN seed ELSE NULL END WHERE tournament_id=? AND status IN ('confirmed','ineligible')").run(t.seeding, t.id);
    // Push the deadline into the future isn't assumed; tournament goes back to published with registration closed until edited.
    d().prepare("UPDATE tournaments SET status='published', bracket_generated_at=NULL, completed_at=NULL, notes=?, updated_at=? WHERE id=?")
      .run(`${NEEDS_ATTENTION} bracket was reset by an admin. Regenerate it or extend registration.`, now(), t.id);
  });
  audit(admin.id, 'bracket.reset', t.name);
}

// ---------- Results & advancement ----------

function advanceWinner(matchId) {
  const m = d().prepare('SELECT * FROM matches WHERE id=?').get(matchId);
  const rounds = totalRounds(m.tournament_id);
  const loser = m.winner_id === m.team1_id ? m.team2_id : m.team1_id;
  if (loser) d().prepare('UPDATE registrations SET placement=? WHERE tournament_id=? AND team_id=?').run(B.placementForLoss(m.round, rounds), m.tournament_id, loser);

  if (!m.next_match_id) {
    d().prepare('UPDATE registrations SET placement=1 WHERE tournament_id=? AND team_id=?').run(m.tournament_id, m.winner_id);
    d().prepare("UPDATE tournaments SET status='completed', completed_at=?, updated_at=? WHERE id=?").run(now(), now(), m.tournament_id);
    return;
  }
  const col = m.next_slot === 1 ? 'team1_id' : 'team2_id';
  d().prepare(`UPDATE matches SET ${col}=? WHERE id=?`).run(m.winner_id, m.next_match_id);
  const next = d().prepare('SELECT * FROM matches WHERE id=?').get(m.next_match_id);
  if (next.team1_id && next.team2_id && next.status === 'pending') d().prepare("UPDATE matches SET status='ready' WHERE id=?").run(next.id);
}

function finalize(matchId, s1, s2) {
  const m = d().prepare('SELECT * FROM matches WHERE id=?').get(matchId);
  const slot = B.validateSeriesScore(m.best_of, s1, s2);
  d().prepare("UPDATE matches SET team1_score=?, team2_score=?, winner_id=?, status='completed', completed_at=? WHERE id=?")
    .run(s1, s2, slot === 1 ? m.team1_id : m.team2_id, now(), m.id);
  advanceWinner(m.id);
}

function userSide(user, m) {
  if (user.id === m.team1_captain) return 1;
  if (user.id === m.team2_captain) return 2;
  return 0;
}

function checkScores(m, s1, s2) {
  try { B.validateSeriesScore(m.best_of, s1, s2); } catch (e) { throw new UserError(e.message); }
}

/** A captain reports a result. The opposing captain must confirm it before the winner advances. */
function reportResult(user, matchId, s1, s2) {
  return db.tx(d(), () => {
    const m = getMatch(matchId);
    if (!m) throw new UserError('Match not found.');
    const side = userSide(user, m);
    if (!side) throw new UserError('Only the captains of these two teams can report this match.');
    if (!['ready', 'reported'].includes(m.status)) throw new UserError('This match is not open for reporting.');
    checkScores(m, s1, s2);
    const teamId = side === 1 ? m.team1_id : m.team2_id;
    if (m.status === 'reported' && m.reported_by_team !== teamId) {
      // Opponent submits a report: identical score = confirmation, different = dispute.
      if (m.team1_score === s1 && m.team2_score === s2) { finalize(m.id, s1, s2); audit(user.id, 'match.confirm', `match ${m.id}`); return 'confirmed'; }
      d().prepare("UPDATE matches SET status='disputed' WHERE id=?").run(m.id);
      audit(user.id, 'match.dispute', `match ${m.id}: counter-report ${s1}-${s2}`);
      return 'disputed';
    }
    d().prepare("UPDATE matches SET team1_score=?, team2_score=?, status='reported', reported_by_team=?, reported_by_user=?, reported_at=? WHERE id=?")
      .run(s1, s2, teamId, user.id, now(), m.id);
    audit(user.id, 'match.report', `match ${m.id}: ${s1}-${s2}`);
    return 'reported';
  });
}

function confirmResult(user, matchId) {
  return db.tx(d(), () => {
    const m = getMatch(matchId);
    if (!m || m.status !== 'reported') throw new UserError('There is no reported result to confirm.');
    const side = userSide(user, m);
    const teamId = side === 1 ? m.team1_id : side === 2 ? m.team2_id : null;
    if (!teamId) throw new UserError('Only the opposing captain can confirm this result.');
    if (teamId === m.reported_by_team) throw new UserError('Waiting for the other captain to confirm your report.');
    finalize(m.id, m.team1_score, m.team2_score);
    audit(user.id, 'match.confirm', `match ${m.id}`);
  });
}

function disputeResult(user, matchId) {
  const m = getMatch(matchId);
  if (!m || m.status !== 'reported') throw new UserError('There is no reported result to dispute.');
  const side = userSide(user, m);
  const teamId = side === 1 ? m.team1_id : side === 2 ? m.team2_id : null;
  if (!teamId || teamId === m.reported_by_team) throw new UserError('Only the opposing captain can dispute this result.');
  d().prepare("UPDATE matches SET status='disputed' WHERE id=?").run(m.id);
  audit(user.id, 'match.dispute', `match ${m.id}`);
}

/** Admin sets the final result directly (resolves disputes, no-shows, corrections). */
function adminSetResult(admin, matchId, s1, s2) {
  return db.tx(d(), () => {
    const m = getMatch(matchId);
    if (!m) throw new UserError('Match not found.');
    if (!m.team1_id || !m.team2_id) throw new UserError('Both teams must be known before a result can be set.');
    if (m.status === 'completed') undoResult(m.id);
    checkScores(m, s1, s2);
    finalize(m.id, s1, s2);
    audit(admin.id, 'match.admin_result', `match ${m.id}: ${s1}-${s2}`);
  });
}

function undoResult(matchId) {
  const m = d().prepare('SELECT * FROM matches WHERE id=?').get(matchId);
  if (m.status !== 'completed') throw new UserError('Only completed matches can be reset.');
  if (m.next_match_id) {
    const next = d().prepare('SELECT * FROM matches WHERE id=?').get(m.next_match_id);
    if (['reported', 'disputed', 'completed'].includes(next.status)) throw new UserError('The next-round match already has a result. Reset that match first.');
    const col = m.next_slot === 1 ? 'team1_id' : 'team2_id';
    d().prepare(`UPDATE matches SET ${col}=NULL, status='pending' WHERE id=?`).run(next.id);
  } else {
    d().prepare("UPDATE tournaments SET status='in_progress', completed_at=NULL WHERE id=?").run(m.tournament_id);
  }
  d().prepare('UPDATE registrations SET placement=NULL WHERE tournament_id=? AND team_id IN (?,?)').run(m.tournament_id, m.team1_id || 0, m.team2_id || 0);
  d().prepare("UPDATE matches SET team1_score=NULL, team2_score=NULL, winner_id=NULL, status='ready', reported_by_team=NULL, reported_by_user=NULL, reported_at=NULL, completed_at=NULL WHERE id=?").run(m.id);
}

function adminResetMatch(admin, matchId) {
  db.tx(d(), () => {
    const m = d().prepare('SELECT * FROM matches WHERE id=?').get(matchId);
    if (!m) throw new UserError('Match not found.');
    if (m.status === 'bye') throw new UserError('Byes cannot be reset.');
    if (m.status === 'completed') undoResult(m.id);
    else if (['reported', 'disputed'].includes(m.status)) {
      d().prepare("UPDATE matches SET team1_score=NULL, team2_score=NULL, status='ready', reported_by_team=NULL, reported_by_user=NULL, reported_at=NULL WHERE id=?").run(m.id);
    } else throw new UserError('Nothing to reset on this match.');
  });
  audit(admin.id, 'match.reset', `match ${matchId}`);
}

// ---------- Scheduler ----------

function runScheduledClosures() {
  const due = d().prepare(`SELECT id, name FROM tournaments WHERE status='published' AND bracket_generated_at IS NULL
    AND registration_closes_at <= ? AND notes NOT LIKE ?`).all(now(), `${NEEDS_ATTENTION}%`);
  const results = [];
  for (const t of due) {
    try { results.push({ id: t.id, ...closeAndGenerate(t.id) }); }
    catch (e) { console.error(`[scheduler] ${t.name}:`, e.message); }
  }
  return results;
}

// ---------- History ----------

function playerHistory(userId) {
  return d().prepare(`
    SELECT t.name AS tournament_name, t.slug AS tournament_slug, t.status AS tournament_status, t.starts_at, t.completed_at,
      tm.name AS team_name, tm.slug AS team_slug, tm.tag AS team_tag, r.placement, r.seed, rp.was_captain, rp.alias_at_time
    FROM registration_players rp JOIN registrations r ON r.id = rp.registration_id
    JOIN tournaments t ON t.id = r.tournament_id JOIN teams tm ON tm.id = r.team_id
    WHERE rp.user_id = ? ORDER BY COALESCE(t.completed_at, t.starts_at, t.registration_closes_at) DESC`).all(userId);
}

function needsAttention(t) { return t.notes.startsWith(NEEDS_ATTENTION) ? t.notes.slice(NEEDS_ATTENTION.length).trim() : ''; }

module.exports = {
  getTournament, listTournaments, registrations, rosterSnapshot, matches, getMatch, totalRounds, registeredCount,
  registrationState, phase, needsAttention,
  createTournament, updateTournament, setStatus, deleteTournament,
  registerTeam, withdrawTeam, adminRemoveRegistration, adminRestoreRegistration, setSeeds,
  closeAndGenerate, resetBracket, reportResult, confirmResult, disputeResult, adminSetResult, adminResetMatch,
  runScheduledClosures, playerHistory, isAdmin,
};
