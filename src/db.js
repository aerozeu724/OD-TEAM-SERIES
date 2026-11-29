'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const config = require('./config');

const MIGRATIONS = [
  // 1 — initial schema
  `
  CREATE TABLE users (
    id            INTEGER PRIMARY KEY,
    meta_id       TEXT NOT NULL UNIQUE,          -- Meta org-scoped user ID
    alias         TEXT NOT NULL,                 -- Meta (Quest) username, refreshed on every login
    alias_lower   TEXT NOT NULL,
    role          TEXT NOT NULL DEFAULT 'player' CHECK (role IN ('player','admin','owner')),
    bio           TEXT NOT NULL DEFAULT '',
    banned        INTEGER NOT NULL DEFAULT 0,
    created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    last_login_at TEXT
  );
  CREATE INDEX users_alias_lower ON users(alias_lower);

  CREATE TABLE sessions (
    id_hash     TEXT PRIMARY KEY,                -- sha256 of the cookie token
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    csrf        TEXT NOT NULL,
    created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    expires_at  TEXT NOT NULL
  );
  CREATE INDEX sessions_user ON sessions(user_id);

  CREATE TABLE teams (
    id          INTEGER PRIMARY KEY,
    name        TEXT NOT NULL,
    name_lower  TEXT NOT NULL UNIQUE,
    tag         TEXT NOT NULL,
    slug        TEXT NOT NULL UNIQUE,
    description TEXT NOT NULL DEFAULT '',
    captain_id  INTEGER NOT NULL REFERENCES users(id),
    created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    disbanded_at TEXT
  );

  CREATE TABLE team_members (
    team_id   INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    user_id   INTEGER NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE, -- one active team per player
    joined_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    PRIMARY KEY (team_id, user_id)
  );

  CREATE TABLE invites (
    id          INTEGER PRIMARY KEY,
    team_id     INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    invited_by  INTEGER NOT NULL REFERENCES users(id),
    status      TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','declined','revoked','expired')),
    created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    responded_at TEXT
  );
  CREATE UNIQUE INDEX invites_one_pending ON invites(team_id, user_id) WHERE status = 'pending';
  CREATE INDEX invites_user ON invites(user_id, status);

  CREATE TABLE tournaments (
    id                      INTEGER PRIMARY KEY,
    slug                    TEXT NOT NULL UNIQUE,
    name                    TEXT NOT NULL,
    summary                 TEXT NOT NULL DEFAULT '',
    description             TEXT NOT NULL DEFAULT '',
    rules                   TEXT NOT NULL DEFAULT '',
    prize                   TEXT NOT NULL DEFAULT '',
    game_mode               TEXT NOT NULL DEFAULT '',
    format                  TEXT NOT NULL DEFAULT 'single_elimination',
    status                  TEXT NOT NULL DEFAULT 'draft'
                            CHECK (status IN ('draft','published','in_progress','completed','cancelled')),
    registration_opens_at   TEXT,
    registration_closes_at  TEXT NOT NULL,
    starts_at               TEXT,
    max_teams               INTEGER NOT NULL DEFAULT 16,
    min_roster              INTEGER NOT NULL DEFAULT 4,
    best_of                 INTEGER NOT NULL DEFAULT 3,
    final_best_of           INTEGER NOT NULL DEFAULT 5,
    seeding                 TEXT NOT NULL DEFAULT 'random' CHECK (seeding IN ('random','registration','manual')),
    bracket_generated_at    TEXT,
    created_by              INTEGER REFERENCES users(id),
    created_at              TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    updated_at              TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    completed_at            TEXT,
    notes                   TEXT NOT NULL DEFAULT ''   -- internal note, e.g. why bracket generation failed
  );

  CREATE TABLE registrations (
    id            INTEGER PRIMARY KEY,
    tournament_id INTEGER NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
    team_id       INTEGER NOT NULL REFERENCES teams(id),
    registered_by INTEGER NOT NULL REFERENCES users(id),
    status        TEXT NOT NULL DEFAULT 'registered'
                  CHECK (status IN ('registered','withdrawn','removed','ineligible','confirmed')),
    seed          INTEGER,
    placement     INTEGER,             -- 1 = champion, 2 = runner-up, 3 = semi-finalist, 5 = quarter-finalist...
    created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    UNIQUE (tournament_id, team_id)
  );

  -- Roster snapshot locked when registration closes (powers player tournament history).
  CREATE TABLE registration_players (
    registration_id INTEGER NOT NULL REFERENCES registrations(id) ON DELETE CASCADE,
    user_id         INTEGER NOT NULL REFERENCES users(id),
    alias_at_time   TEXT NOT NULL,
    was_captain     INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (registration_id, user_id)
  );

  CREATE TABLE matches (
    id            INTEGER PRIMARY KEY,
    tournament_id INTEGER NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
    round         INTEGER NOT NULL,           -- 1 = first round
    position      INTEGER NOT NULL,           -- 0-based slot within round
    best_of       INTEGER NOT NULL,
    team1_id      INTEGER REFERENCES teams(id),
    team2_id      INTEGER REFERENCES teams(id),
    seed1         INTEGER,
    seed2         INTEGER,
    team1_score   INTEGER,
    team2_score   INTEGER,
    winner_id     INTEGER REFERENCES teams(id),
    status        TEXT NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending','ready','reported','disputed','completed','bye')),
    reported_by_team INTEGER REFERENCES teams(id),
    reported_by_user INTEGER REFERENCES users(id),
    reported_at   TEXT,
    completed_at  TEXT,
    next_match_id INTEGER REFERENCES matches(id),
    next_slot     INTEGER,                    -- 1 or 2
    UNIQUE (tournament_id, round, position)
  );

  CREATE TABLE audit_log (
    id         INTEGER PRIMARY KEY,
    user_id    INTEGER REFERENCES users(id),
    action     TEXT NOT NULL,
    detail     TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  `,
];

function open(file = config.dbPath) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  migrate(db);
  return db;
}

function migrate(db) {
  db.exec('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)');
  const row = db.prepare('SELECT version FROM schema_version').get();
  let v = row ? row.version : 0;
  if (!row) db.prepare('INSERT INTO schema_version (version) VALUES (0)').run();
  while (v < MIGRATIONS.length) {
    tx(db, () => {
      db.exec(MIGRATIONS[v]);
      db.prepare('UPDATE schema_version SET version = ?').run(v + 1);
    });
    v++;
  }
}

// Run fn inside a transaction (nested calls just join the outer one).
function tx(db, fn) {
  if (db.__inTx) return fn();
  db.exec('BEGIN IMMEDIATE');
  db.__inTx = true;
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch {}
    throw e;
  } finally {
    db.__inTx = false;
  }
}

let shared;
function get() {
  if (!shared) shared = open();
  return shared;
}
function setShared(db) { shared = db; }

module.exports = { open, get, setShared, tx };
