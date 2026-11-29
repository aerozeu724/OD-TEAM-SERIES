'use strict';
// Pure bracket maths — no database access, fully unit tested.
const crypto = require('node:crypto');

const nextPow2 = (n) => { let p = 1; while (p < n) p *= 2; return p; };

// Standard tournament seed order, e.g. size 8 -> [1,8,4,5,2,7,3,6].
// Adjacent pairs are first-round matchups; seeds 1 and 2 can only meet in the final.
function seedOrder(size) {
  let order = [1];
  while (order.length < size) {
    const n = order.length * 2 + 1;
    order = order.flatMap((s) => [s, n - s]);
  }
  return order;
}

// Cryptographically fair Fisher–Yates shuffle.
function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/**
 * Plan a single-elimination bracket.
 * @param {number} teamCount number of seeded teams (seeds 1..teamCount)
 * @returns {{rounds:number,size:number,matches:Array<{round,position,seed1,seed2,nextRound,nextPosition,nextSlot}>}}
 * Seeds above teamCount are byes; they are always paired against top seeds, so no match ever has two byes.
 */
function planSingleElimination(teamCount) {
  if (teamCount < 2) throw new Error('At least two teams are needed for a bracket.');
  const size = nextPow2(teamCount);
  const rounds = Math.log2(size);
  const order = seedOrder(size);
  const matches = [];
  for (let r = 1; r <= rounds; r++) {
    const count = size / 2 ** r;
    for (let p = 0; p < count; p++) {
      const m = { round: r, position: p, seed1: null, seed2: null, nextRound: null, nextPosition: null, nextSlot: null };
      if (r === 1) {
        const a = order[p * 2], b = order[p * 2 + 1];
        m.seed1 = a <= teamCount ? a : null;
        m.seed2 = b <= teamCount ? b : null;
      }
      if (r < rounds) { m.nextRound = r + 1; m.nextPosition = Math.floor(p / 2); m.nextSlot = (p % 2) + 1; }
      matches.push(m);
    }
  }
  return { rounds, size, matches };
}

// Placement for a team eliminated in `round` of a bracket with `rounds` rounds.
// Final loser = 2, semi-final losers = 3 (3rd–4th), quarter-final losers = 5 (5th–8th) ...
function placementForLoss(round, rounds) {
  return 2 ** (rounds - round) + 1;
}

function placementLabel(p) {
  if (!p) return '';
  if (p === 1) return 'Champion';
  if (p === 2) return 'Runner-up';
  const hi = (p - 1) * 2;
  return `${ordinal(p)}–${ordinal(hi)}`;
}
function ordinal(n) {
  const s = ['th', 'st', 'nd', 'rd'], v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}

function roundName(round, rounds) {
  const fromEnd = rounds - round;
  if (fromEnd === 0) return 'Grand Final';
  if (fromEnd === 1) return 'Semi-finals';
  if (fromEnd === 2) return 'Quarter-finals';
  return `Round of ${2 ** (fromEnd + 1)}`;
}

const winsNeeded = (bestOf) => Math.floor(bestOf / 2) + 1;

// Validate a best-of series score. Returns the winning slot (1|2) or throws.
function validateSeriesScore(bestOf, s1, s2) {
  const need = winsNeeded(bestOf);
  if (!Number.isInteger(s1) || !Number.isInteger(s2) || s1 < 0 || s2 < 0) throw new Error('Scores must be whole numbers.');
  if (s1 === s2) throw new Error('A series cannot end in a draw.');
  const [w, l] = s1 > s2 ? [s1, s2] : [s2, s1];
  if (w !== need || l >= need) throw new Error(`This is a best-of-${bestOf}: the winner must have exactly ${need} game win${need > 1 ? 's' : ''}.`);
  return s1 > s2 ? 1 : 2;
}

module.exports = { nextPow2, seedOrder, shuffle, planSingleElimination, placementForLoss, placementLabel, ordinal, roundName, winsNeeded, validateSeriesScore };
