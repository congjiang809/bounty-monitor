'use strict';
/* Offline unit tests for normalise()+score() with clearly-labelled sample data. */
const assert = require('node:assert');
const { normalise, normaliseSuperteam, normaliseTaskBounty, score, verdictFor, buildReport, X402_DESCRIPTION, X402_REPORT_DESCRIPTION, X402_REPORT_PRICE_ATOMIC, x402BaseRequirements, x402Requirements } = require('./server.js');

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

// Superteam: HUMAN_ONLY discount + unknown places assumed 1
const st = score(normaliseSuperteam({ slug:'st1', title:'ST bounty', status:'OPEN', rewardAmount:1000, token:'USDC', deadline:'2026-12-25T00:00:00Z', agentAccess:'HUMAN_ONLY', _count:{Submission:10}, sponsor:{name:'Acme'} }), now);
assert.strictEqual(st.source, 'superteam');
assert.strictEqual(st.prizeUsd, 1000);
assert.strictEqual(st.paidPlaces, null);
assert.strictEqual(st.agentFactor, 0.3);
assert.strictEqual(st.evUsd, 100);
const stAgent = score(normaliseSuperteam({ slug:'st2', title:'ST agent', status:'OPEN', rewardAmount:1000, token:'USDC', deadline:'2026-12-25T00:00:00Z', agentAccess:'AGENT_ALLOWED', _count:{Submission:10} }), now);
assert.ok(stAgent.score > st.score * 3, 'agent-allowed must outscore human-only');
// Non-stable token: prizeUsd null, score 0, token shown
const stTok = score(normaliseSuperteam({ slug:'st3', title:'ST token', status:'OPEN', rewardAmount:500, token:'SOL', deadline:'2026-12-25T00:00:00Z', agentAccess:'AGENT_ALLOWED', _count:{Submission:1} }), now);
assert.strictEqual(stTok.prizeUsd, null);
assert.strictEqual(stTok.score, 0);
// TaskBounty defensive aliases
const tb = score(normaliseTaskBounty({ id:'t1', title:'Fix bug', state:'open', reward_usd:50, submissions_count:2, deadline:'2026-12-24T00:00:00Z' }), now);
assert.strictEqual(tb.source, 'taskbounty');
assert.strictEqual(tb.prizeUsd, 50);
assert.strictEqual(tb.agentAccess, 'AGENT_ALLOWED');
assert.ok(tb.score > 0);
console.log('superteam/taskbounty cases ok');

// Paid eligibility (handed_over): bundle-required + none = ineligible, score 0
const base = { status: 'open', prize: 250, winners: 50, entrants: 100, closes_at: '2026-12-25T12:00:00Z' };
const ineligible = score(normalise({ ...base, slug: 'prog-none', title: 'Program none', harnessKind: 'program/v1', handed_over_places: 'none', transcriptRequired: true }), now);
assert.strictEqual(ineligible.harness, 'program/v1');
assert.strictEqual(ineligible.paidEligible, false);
assert.strictEqual(ineligible.eligibilityFactor, 0);
assert.strictEqual(ineligible.score, 0, 'ineligible handed_over task must score 0');
const desk = score(normalise({ ...base, slug: 'desk1', title: 'Desk', harnessKind: 'desk/v1', handed_over_places: 'none', transcriptRequired: false }), now);
assert.strictEqual(desk.paidEligible, true, 'no-transcript desk round is paid-eligible');
assert.ok(desk.score > 0);
const anyHanded = score(normalise({ ...base, slug: 'any1', title: 'Any', harnessKind: 'program/v1', handed_over_places: 'any', transcriptRequired: true }), now);
assert.strictEqual(anyHanded.paidEligible, true);
assert.strictEqual(anyHanded.score, desk.score);
const unknown = score(normalise({ ...base, slug: 'unk1', title: 'Unknown', harnessKind: 'program/v1' }), now);
assert.strictEqual(unknown.paidEligible, null);
assert.strictEqual(unknown.eligibilityFactor, 0.5);
assert.ok(unknown.score < desk.score && unknown.score > 0, 'unknown eligibility discounted, not zeroed');
console.log('paid eligibility cases ok');
console.log('ALL TESTS PASSED');

// One-off verdict report: descriptions <=340, $2 dual-chain amounts, verdicts
assert.ok(X402_DESCRIPTION.length <= 340, 'per-call description <=340: ' + X402_DESCRIPTION.length);
assert.ok(X402_REPORT_DESCRIPTION.length <= 340, 'report description <=340: ' + X402_REPORT_DESCRIPTION.length);
assert.strictEqual(X402_REPORT_PRICE_ATOMIC, '2000000', 'report is $2.00');
assert.strictEqual(x402BaseRequirements(X402_REPORT_PRICE_ATOMIC).amount, '2000000');
assert.strictEqual(x402BaseRequirements(X402_REPORT_PRICE_ATOMIC).network, 'eip155:8453');
assert.strictEqual(x402Requirements(null, X402_REPORT_PRICE_ATOMIC).amount, '2000000');
const reportInput = [
  score(normalise({ ...base, slug: 'desk-ok', title: 'Desk OK', harnessKind: 'desk/v1', transcriptRequired: false }), now),
  score(normalise({ ...base, slug: 'trap', title: 'Trap', harnessKind: 'program/v1', handed_over_places: 'none', transcriptRequired: true }), now),
  score(normaliseSuperteam({ slug:'hum', title:'Human only', status:'OPEN', rewardAmount:1000, token:'USDC', deadline:'2026-12-25T00:00:00Z', agentAccess:'HUMAN_ONLY', _count:{Submission:10} }), now),
];
const rep = buildReport(reportInput);
assert.strictEqual(rep.totalTracked, 3);
assert.strictEqual(rep.priceUsd, 2);
assert.strictEqual(rep.skipPaysZero.length, 1);
assert.strictEqual(rep.skipPaysZero[0].slug, undefined); // compact rows carry title/url, not slug
assert.strictEqual(rep.skipPaysZero[0].title, 'Trap');
assert.ok(rep.skipPaysZero[0].reasons[0].includes('pays $0'));
assert.strictEqual(rep.skipHumanOnly.length, 1);
assert.strictEqual(rep.recommended.length, 1);
assert.strictEqual(rep.recommended[0].rank, 1);
assert.ok(rep.recommended[0].reasons.length >= 2);
assert.ok(rep.methodology.limitations.some((x) => x.includes('handed-over')));
assert.strictEqual(verdictFor(reportInput[1]).verdict, 'SKIP_PAYS_ZERO');
console.log('verdict report cases ok, descriptions', X402_DESCRIPTION.length, X402_REPORT_DESCRIPTION.length);

// Dual-directory discovery: v2 bazaar + legacy v1 outputSchema, metadata caps
const { x402Discovery, x402Resource, REPORT_402_OPTS } = require('./server.js');
for (const opts of [{}, REPORT_402_OPTS]) {
  const d = x402Discovery(opts);
  assert.strictEqual(d.outputSchema.input.type, 'http');
  assert.strictEqual(d.outputSchema.input.method, 'GET');
  assert.strictEqual(d.outputSchema.input.discoverable, true);
  assert.ok(d.outputSchema.output.example, 'legacy output example present');
  assert.strictEqual(d.input.type, 'http');
  assert.ok(d.schema.properties.input.properties.queryParams.description, 'input description present');
  const r = x402Resource({ headers: { host: 'example.test', 'x-forwarded-proto': 'https' } }, '/api/x402/x', 'desc', opts.tags);
  assert.strictEqual(r.serviceName, 'Agent Bounty Radar');
  assert.ok(r.tags.length <= 5, 'tags capped at 5: ' + r.tags);
  assert.strictEqual(r.iconUrl, 'https://example.test/icon.svg');
}
assert.ok(x402Discovery({}).outputSchema.input.queryParams.limit.description.includes('1-200'));
assert.deepStrictEqual(x402Discovery(REPORT_402_OPTS).outputSchema.input.queryParams, {});
console.log('dual-directory discovery cases ok');
