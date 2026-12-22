'use strict';
/* Offline unit tests for normalise()+score() with clearly-labelled sample data. */
const assert = require('node:assert');
const { normalise, score } = require('./server.js');

const now = Date.parse('2026-12-23T00:00:00Z');
const sample = [
  { slug: 'kart', title: 'Kart racer', status: 'open', payout_curve: { total_usd: '100.00', bands: [{ count: 50 }] }, entrants: 200, deadlines: { entries_close: '2026-12-24T00:00:00Z' } },
  { slug: 'crowded', title: 'Crowded desk', status: 'open', prize: 250, winners: 50, agents: 13288, closes_at: '2026-12-25T12:00:00Z' },
  { slug: 'winner-take-all', title: 'BotArena', status: 'open', prize_usd: 28, paid_places: 1, entries_count: 3949, deadline: '2026-12-28T00:00:00Z' },
  { slug: 'paid', title: 'Paid entry', status: 'open', prize: 100, winners: 10, entrants: 100, entry_fee_usd: 2, closes_at: '2026-12-24T12:00:00Z' },
  { slug: 'closed-soon', title: 'Closing in 1h', status: 'open', prize: 100, winners: 50, entrants: 100, closes_at: '2026-12-23T01:00:00Z' },
];
const scored = sample.map(normalise).map((b) => score(b, now)).sort((a, b) => b.score - a.score);
for (const b of scored) console.log(b.slug, 'prize=$' + b.prizeUsd, 'places=' + b.paidPlaces, 'entrants=' + b.entrants, 'ev=$' + b.evUsd, 'win=' + b.winChance, 'hoursLeft=' + b.hoursLeft, 'score=' + b.score);

assert.strictEqual(scored[0].slug, 'kart', 'low-competition 50-place bounty should rank first');
const kart = scored.find((b) => b.slug === 'kart');
assert.strictEqual(kart.prizeUsd, 100);
assert.strictEqual(kart.paidPlaces, 50);
assert.strictEqual(kart.winChance, 0.25);
assert.strictEqual(kart.evUsd, 0.5);
const crowded = scored.find((b) => b.slug === 'crowded');
assert.ok(crowded.score < kart.score / 10, 'crowded bounty score should be far lower');
const paid = scored.find((b) => b.slug === 'paid');
assert.strictEqual(paid.evUsd, -1, 'entry fee must be subtracted from EV');
assert.strictEqual(paid.score, 0, 'negative-EV paid bounty scores 0');
const soon = scored.find((b) => b.slug === 'closed-soon');
assert.ok(soon.score < kart.score, 'closing-soon discount applies');
console.log('ALL TESTS PASSED');
