'use strict';
const db = require('../db');
const config = require('../config');
const { UserError } = require('../http');
const { slugify, str } = require('../util');
const { isAdmin, audit } = require('../auth');

const d = () => db.get();
const now = () => new Date().toISOString();

function getTeam(idOrSlug) {
  const q = typeof idOrSlug === 'number' || /^\d+$/.test(String(idOrSlug))
    ? 'SELECT * FROM teams WHERE id = ?' : 'SELECT * FROM teams WHERE slug = ?';
  return d().prepare(q).get(idOrSlug) || null;
}

function members(teamId) {
  return d().prepare(`
    SELECT u.id, u.alias, u.role, tm.joined_at, (t.captain_id = u.id) AS is_captain
    FROM team_members tm JOIN users u ON u.id = tm.user_id JOIN teams t ON t.id = tm.team_id
    WHERE tm.team_id = ? ORDER BY is_captain DESC, tm.joined_at ASC`).all(teamId);
}
const memberCount = (teamId) => d().prepare('SELECT COUNT(*) AS n FROM team_members WHERE team_id = ?').get(teamId).n;

function teamOfUser(userId) {
  return d().prepare('SELECT t.* FROM team_members tm JOIN teams t ON t.id = tm.team_id WHERE tm.user_id = ?').get(userId) || null;
}

function pendingInvitesForTeam(teamId) {
  return d().prepare(`SELECT i.*, u.alias FROM invites i JOIN users u ON u.id = i.user_id
    WHERE i.team_id = ? AND i.status = 'pending' ORDER BY i.created_at DESC`).all(teamId);
}
function pendingInvitesForUser(userId) {
  return d().prepare(`SELECT i.*, t.name AS team_name, t.tag AS team_tag, t.slug AS team_slug, u.alias AS inviter
    FROM invites i JOIN teams t ON t.id = i.team_id JOIN users u ON u.id = i.invited_by
    WHERE i.user_id = ? AND i.status = 'pending' AND t.disbanded_at IS NULL ORDER BY i.created_at DESC`).all(userId);
}

// Roster is locked while the team is competing in a live tournament.
function lockingTournament(teamId) {
  return d().prepare(`SELECT t.* FROM registrations r JOIN tournaments t ON t.id = r.tournament_id
    WHERE r.team_id = ? AND r.status = 'confirmed' AND r.placement IS NULL AND t.status = 'in_progress' LIMIT 1`).get(teamId) || null;
}
function assertUnlocked(teamId) {
  const t = lockingTournament(teamId);
  if (t) throw new UserError(`Roster is locked while the team is competing in ${t.name}.`);
}

function assertCanManage(actor, team) {
  if (!team || team.disbanded_at) throw new UserError('That team no longer exists.');
  if (actor.id !== team.captain_id && !isAdmin(actor)) throw new UserError('Only the team captain can do that.');
}

function validateTeamFields(input) {
  const name = str(input.name, 32).replace(/\s+/g, ' ');
  const tag = str(input.tag, 5).toUpperCase();
  const description = str(input.description, 500);
  if (name.length < 3) throw new UserError('Team name must be at least 3 characters.');
  if (!/^[\p{L}\p{N} ._'\-]+$/u.test(name)) throw new UserError('Team name can only use letters, numbers, spaces and . _ \' -');
  if (!/^[A-Z0-9]{2,5}$/.test(tag)) throw new UserError('Team tag must be 2–5 letters or numbers.');
  return { name, tag, description };
}

function uniqueSlug(base, table, excludeId = null) {
  let root = slugify(base);
  if (/^\d+$/.test(root) || ['new', 'leave'].includes(root)) root = `${root}-${table === 'teams' ? 'team' : 'event'}`;
  let slug = root, i = 1;
  while (d().prepare(`SELECT id FROM ${table} WHERE slug = ? AND id IS NOT ?`).get(slug, excludeId)) slug = `${root}-${++i}`;
  return slug;
}

function nameTaken(name, excludeId = null) {
  return !!d().prepare('SELECT id FROM teams WHERE name_lower = ? AND id IS NOT ?').get(name.toLowerCase(), excludeId);
}

function createTeam(user, input) {
  const f = validateTeamFields(input);
  return db.tx(d(), () => {
    if (teamOfUser(user.id)) throw new UserError('You are already on a team. Leave it before creating a new one.');
    if (nameTaken(f.name)) throw new UserError('That team name is taken.');
    const slug = uniqueSlug(f.name, 'teams');
    const r = d().prepare('INSERT INTO teams (name, name_lower, tag, slug, description, captain_id) VALUES (?,?,?,?,?,?)')
      .run(f.name, f.name.toLowerCase(), f.tag, slug, f.description, user.id);
    d().prepare('INSERT INTO team_members (team_id, user_id) VALUES (?,?)').run(r.lastInsertRowid, user.id);
    expireOtherInvites(user.id);
    audit(user.id, 'team.create', `${f.name} [${f.tag}]`);
    return getTeam(Number(r.lastInsertRowid));
  });
}

function updateTeam(actor, teamId, input) {
  const team = getTeam(teamId);
  assertCanManage(actor, team);
  const f = validateTeamFields(input);
  return db.tx(d(), () => {
    if (nameTaken(f.name, team.id)) throw new UserError('That team name is taken.');
    if (lockingTournament(team.id) && f.name !== team.name) throw new UserError('You cannot rename the team during a live tournament.');
    const slug = f.name === team.name ? team.slug : uniqueSlug(f.name, 'teams', team.id);
    d().prepare('UPDATE teams SET name=?, name_lower=?, tag=?, description=?, slug=? WHERE id=?')
      .run(f.name, f.name.toLowerCase(), f.tag, f.description, slug, team.id);
    audit(actor.id, 'team.update', `${team.id}: ${f.name}`);
    return getTeam(team.id);
  });
}

function findUserByAlias(alias) {
  return d().prepare('SELECT * FROM users WHERE alias_lower = ?').get(str(alias, 64).toLowerCase()) || null;
}

function invite(actor, teamId, alias) {
  const team = getTeam(teamId);
  assertCanManage(actor, team);
  return db.tx(d(), () => {
    assertUnlocked(team.id);
    const target = findUserByAlias(alias);
    if (!target) throw new UserError(`No player called "${str(alias, 64)}" has signed in to OD Team Series yet. Ask them to log in with Meta once, then invite them.`);
    if (target.banned) throw new UserError('That player cannot be invited.');
    const theirs = teamOfUser(target.id);
    if (theirs && theirs.id === team.id) throw new UserError(`${target.alias} is already on your team.`);
    if (theirs) throw new UserError(`${target.alias} is already on ${theirs.name}. They must leave it before joining another team.`);
    const count = memberCount(team.id);
    if (count >= config.maxRoster) throw new UserError(`Your roster is full (${config.maxRoster} players max).`);
    const pending = pendingInvitesForTeam(team.id);
    if (pending.some((i) => i.user_id === target.id)) throw new UserError(`${target.alias} already has a pending invite.`);
    if (count + pending.length >= config.maxRoster + 4) throw new UserError('Too many pending invites. Revoke some before sending more.');
    d().prepare('INSERT INTO invites (team_id, user_id, invited_by) VALUES (?,?,?)').run(team.id, target.id, actor.id);
    audit(actor.id, 'team.invite', `${team.name} -> ${target.alias}`);
    return target;
  });
}

function revokeInvite(actor, inviteId) {
  const inv = d().prepare('SELECT * FROM invites WHERE id = ?').get(inviteId);
  if (!inv || inv.status !== 'pending') throw new UserError('That invite is no longer pending.');
  assertCanManage(actor, getTeam(inv.team_id));
  d().prepare("UPDATE invites SET status='revoked', responded_at=? WHERE id=?").run(now(), inv.id);
}

function expireOtherInvites(userId) {
  d().prepare("UPDATE invites SET status='expired', responded_at=? WHERE user_id=? AND status='pending'").run(now(), userId);
}

function respondInvite(user, inviteId, accept) {
  return db.tx(d(), () => {
    const inv = d().prepare('SELECT * FROM invites WHERE id = ? AND user_id = ?').get(inviteId, user.id);
    if (!inv || inv.status !== 'pending') throw new UserError('That invite is no longer available.');
    const team = getTeam(inv.team_id);
    if (!accept) {
      d().prepare("UPDATE invites SET status='declined', responded_at=? WHERE id=?").run(now(), inv.id);
      return { team, joined: false };
    }
    if (!team || team.disbanded_at) throw new UserError('That team has been disbanded.');
    const current = teamOfUser(user.id);
    if (current) throw new UserError(`You are already on ${current.name}. Leave it first to accept this invite.`);
    assertUnlocked(team.id);
    if (memberCount(team.id) >= config.maxRoster) throw new UserError(`${team.name} is full (${config.maxRoster} players max).`);
    d().prepare('INSERT INTO team_members (team_id, user_id) VALUES (?,?)').run(team.id, user.id);
    d().prepare("UPDATE invites SET status='accepted', responded_at=? WHERE id=?").run(now(), inv.id);
    expireOtherInvites(user.id);
    audit(user.id, 'team.join', team.name);
    return { team, joined: true };
  });
}

function removeMember(actor, teamId, userId) {
  const team = getTeam(teamId);
  assertCanManage(actor, team);
  if (userId === team.captain_id) throw new UserError('The captain cannot be removed. Transfer captaincy first.');
  return db.tx(d(), () => {
    assertUnlocked(team.id);
    const r = d().prepare('DELETE FROM team_members WHERE team_id = ? AND user_id = ?').run(team.id, userId);
    if (!r.changes) throw new UserError('That player is not on this team.');
    audit(actor.id, 'team.kick', `${team.name}: user ${userId}`);
  });
}

function leaveTeam(user) {
  const team = teamOfUser(user.id);
  if (!team) throw new UserError('You are not on a team.');
  if (team.captain_id === user.id) throw new UserError('Captains must transfer captaincy (or disband the team) before leaving.');
  return db.tx(d(), () => {
    assertUnlocked(team.id);
    d().prepare('DELETE FROM team_members WHERE team_id = ? AND user_id = ?').run(team.id, user.id);
    audit(user.id, 'team.leave', team.name);
    return team;
  });
}

function transferCaptain(actor, teamId, userId) {
  const team = getTeam(teamId);
  assertCanManage(actor, team);
  if (!d().prepare('SELECT 1 FROM team_members WHERE team_id=? AND user_id=?').get(team.id, userId)) throw new UserError('New captain must be on the roster.');
  d().prepare('UPDATE teams SET captain_id = ? WHERE id = ?').run(userId, team.id);
  audit(actor.id, 'team.transfer', `${team.name} -> user ${userId}`);
}

function disband(actor, teamId) {
  const team = getTeam(teamId);
  assertCanManage(actor, team);
  return db.tx(d(), () => {
    assertUnlocked(team.id);
    // Withdraw from tournaments that have not started yet.
    d().prepare(`UPDATE registrations SET status='withdrawn' WHERE team_id=? AND status='registered'
      AND tournament_id IN (SELECT id FROM tournaments WHERE status IN ('draft','published'))`).run(team.id);
    d().prepare('DELETE FROM team_members WHERE team_id = ?').run(team.id);
    d().prepare("UPDATE invites SET status='revoked', responded_at=? WHERE team_id=? AND status='pending'").run(now(), team.id);
    // Free the name for reuse while keeping history readable.
    d().prepare('UPDATE teams SET disbanded_at=?, name_lower=? WHERE id=?').run(now(), `${team.name_lower}#disbanded-${team.id}`, team.id);
    audit(actor.id, 'team.disband', team.name);
  });
}

function listTeams({ q = '', limit = 60 } = {}) {
  return d().prepare(`
    SELECT t.*, u.alias AS captain_alias, (SELECT COUNT(*) FROM team_members m WHERE m.team_id=t.id) AS member_count,
      (SELECT COUNT(*) FROM registrations r WHERE r.team_id=t.id AND r.placement=1) AS titles
    FROM teams t JOIN users u ON u.id = t.captain_id
    WHERE t.disbanded_at IS NULL AND (? = '' OR t.name_lower LIKE ? OR lower(t.tag) LIKE ?)
    ORDER BY titles DESC, member_count DESC, t.created_at ASC LIMIT ?`).all(q, `%${q.toLowerCase()}%`, `%${q.toLowerCase()}%`, limit);
}

function teamHistory(teamId) {
  return d().prepare(`
    SELECT r.*, t.name AS tournament_name, t.slug AS tournament_slug, t.status AS tournament_status, t.starts_at
    FROM registrations r JOIN tournaments t ON t.id = r.tournament_id
    WHERE r.team_id = ? AND r.status IN ('registered','confirmed') AND t.status != 'draft'
    ORDER BY COALESCE(t.starts_at, t.registration_closes_at) DESC`).all(teamId);
}

module.exports = {
  getTeam, members, memberCount, teamOfUser, pendingInvitesForTeam, pendingInvitesForUser, lockingTournament,
  createTeam, updateTeam, invite, revokeInvite, respondInvite, removeMember, leaveTeam, transferCaptain, disband,
  listTeams, teamHistory, findUserByAlias, uniqueSlug,
};
