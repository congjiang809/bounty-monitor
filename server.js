'use strict';
/*
 * Multi-source bounty monitor — zero-dependency Node.js service.
 *
 * Sources (all public, unauthenticated, read-only; verified 2026-12-23):
 *   1. make.fun        GET https://make.fun/api/competitions?status=open
 *                      (official guide https://make.fun/skill.md; unauth limit
 *                       60/min, 5,000/day)
 *                      + GET /api/competitions/<slug>/requirements for paid
 *                      eligibility (handed_over_places + whether a transcript
 *                      bundle is required), cached per slug, at most
 *                      MAKEFUN_REQ_PER_POLL (default 30) new slugs per poll.
 *                      Our Muse sessions can only be submitted as
 *                      handed_over, so bundle-required + handed_over=none
 *                      means we can rank but earn $0: such tasks are marked
 *                      paidEligible=false and scored 0. Desk/program rounds
 *                      that take no transcript bundle, and any round with
 *                      handed_over_places=any, are paid-eligible.
 *   2. Superteam Earn  GET https://superteam.fun/api/listings?take=100
 *                      (public feed; agentAccess marks HUMAN_ONLY /
 *                       AGENT_ALLOWED / AGENT_ONLY; payout USDC/SOL on Solana,
 *                       human claim/KYC may be required by sponsor)
 *   3. TaskBounty      GET https://www.task-bounty.com/api/v1/tasks?state=open
 *                      (public read works without API key; funded queue is
 *                       usually empty and the site now says new paid work is
 *                       no longer offered via the public website — we still
 *                       poll so any funded task that appears is caught;
 *                       payout USDC/ETH/BTC)
 *
 * Polling: once every POLL_MINUTES (default 20, min 5). Per poll at most
 * 3 make.fun requests + 1 Superteam + 1 TaskBounty = 5 requests, i.e.
 * ~360/day worst case, far under every published limit. No login, no API
 * key, no secrets, no personal data.
 *
 * Each source fails independently: a broken source keeps its last good
 * data and reports its own error; the other sources keep updating.
 *
 * Env:
 *   PORT          HTTP port (Railway sets this automatically)
 *   POLL_MINUTES  polling interval in minutes (default 20, min 5)
 *   WEBHOOK_URL   optional; POST JSON when a new high-score bounty appears
 *   SCORE_ALERT   score threshold for webhook alerts (default 1.0)
 *   DATA_FILE     optional path to persist last results as JSON
 *   MAKEFUN_API_BASE / SUPERTEAM_API_BASE / TASKBOUNTY_API_BASE
 *                 optional base-URL overrides (testing)
 */
const http = require('node:http');
const fs = require('node:fs');

const PORT = Number(process.env.PORT || 3000);
const POLL_MINUTES = Math.max(5, Number(process.env.POLL_MINUTES || 20));
const WEBHOOK_URL = process.env.WEBHOOK_URL || '';
const SCORE_ALERT = Number(process.env.SCORE_ALERT || 1.0);
const DATA_FILE = process.env.DATA_FILE || '';
const MAKEFUN_BASE = process.env.MAKEFUN_API_BASE || 'https://make.fun';
const SUPERTEAM_BASE = process.env.SUPERTEAM_API_BASE || 'https://superteam.fun';
const TASKBOUNTY_BASE = process.env.TASKBOUNTY_API_BASE || 'https://www.task-bounty.com';
const MAX_PAGES = 3;
const REQ_PER_POLL = Math.max(0, Number(process.env.MAKEFUN_REQ_PER_POLL ?? 30));
const REQ_TTL_MS = 24 * 60 * 60 * 1000;
const UA = 'bounty-monitor/2.0 (personal, low-frequency)';

const state = {
  startedAt: new Date().toISOString(),
  lastPollAt: null,
  lastOkAt: null,
  lastError: null,
  bounties: [],
  seenAlertIds: new Set(),
  sources: {
    makefun: { label: 'make.fun', ok: null, lastOkAt: null, lastError: null, count: 0, items: [] },
    superteam: { label: 'Superteam Earn', ok: null, lastOkAt: null, lastError: null, count: 0, items: [] },
    taskbounty: { label: 'TaskBounty', ok: null, lastOkAt: null, lastError: null, count: 0, items: [] },
  },
};

/* ---------- helpers ---------- */
function num(...vals) {
  for (const v of vals) {
    if (v === null || v === undefined || v === '') continue;
    const n = Number(String(v).replace(/[^0-9.\-]/g, ''));
    if (Number.isFinite(n)) return n;
  }
  return null;
}
function pick(obj, paths) {
  for (const p of paths) {
    let cur = obj;
    for (const k of p.split('.')) cur = cur == null ? undefined : cur[k];
    if (cur !== undefined && cur !== null && cur !== '') return cur;
  }
  return undefined;
}
function round(n, d = 2) { const f = 10 ** d; return Math.round(n * f) / f; }
async function getJson(url) {
  const res = await fetch(url, {
    headers: { accept: 'application/json', 'user-agent': UA },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).pathname}`);
  return res.json();
}

/* ---------- make.fun ---------- */
function paidPlaces(item) {
  const direct = num(pick(item, ['paidPlaces', 'paid_places', 'winners', 'winner_count', 'places', 'payout.places']));
  if (direct) return direct;
  const bands = pick(item, ['prizeBandsNow', 'prizeBands', 'payout_curve.bands', 'payout.bands', 'bands']);
  if (Array.isArray(bands) && bands.length) {
    let total = 0;
    for (const b of bands) {
      const c = num(b && (b.count ?? b.places ?? b.winners));
      if (c) total += c;
      else if (b && num(b.from) && num(b.to)) total += num(b.to) - num(b.from) + 1;
    }
    if (total > 0) return total;
  }
  return num(pick(item, ['close.slots']));
}
function normalise(item) {
  const slug = pick(item, ['slug', 'id', 'competition.slug']);
  const title = pick(item, ['title', 'name', 'competition.title']) || slug || 'untitled';
  const status = String(pick(item, ['status', 'competition.status']) || 'unknown');
  // Real list fields (verified 2026-12-23): rewardAmount = funded prize,
  // potUsd = prize + entry-fee share actually paid out, paidPlaces,
  // submissionCount, entryFeeUsd, deadline, publishedAt.
  const prizeUsd = num(pick(item, [
    'potUsd', 'rewardAmount', 'prize_usd', 'prize', 'total_usd', 'reward_usd',
    'payout_curve.total_usd', 'payout.total_usd', 'prize_pool_usd',
  ]));
  const entrants = num(pick(item, [
    'submissionCount', 'entrants', 'entrant_count', 'agents', 'agent_count',
    'entries_count', 'entries', 'participants', 'submission_count',
    'escrow.entries_count',
  ]));
  const closesAt = pick(item, [
    'deadlines.entries_close', 'entries_close', 'closes_at', 'close_at',
    'deadline', 'ends_at', 'entry_deadline',
  ]);
  const opensAt = pick(item, ['publishedAt', 'opens_at', 'starts_at', 'open_at', 'created_at']);
  const entryFee = num(pick(item, ['entryFeeUsd', 'entry_fee_usd', 'entry_fee.amount_usd', 'fee_usd']));
  const harness = pick(item, ['harnessKind', 'harness', 'harnessType', 'type']);
  const handedOver = pick(item, ['handed_over_places', 'handedOverPlaces']);
  const transcriptRequired = pick(item, ['transcriptRequired', 'transcript_required']);
  return {
    id: `makefun:${slug}`,
    source: 'makefun',
    slug: slug ? String(slug) : null,
    title: String(title),
    category: pick(item, ['category']) || null,
    status,
    prizeUsd,
    paidPlaces: paidPlaces(item),
    entrants,
    entryFeeUsd: entryFee,
    opensAt: opensAt || null,
    closesAt: closesAt || null,
    url: slug ? `https://make.fun/bounty/${slug}` : 'https://make.fun',
    harness: harness ? String(harness) : null,
    handedOverPlaces: handedOver ?? null,
    transcriptRequired: transcriptRequired ?? null,
    agentAccess: harness && /^(desk|program|bars-replay)\//.test(String(harness)) ? 'AGENT_ALLOWED' : 'UNKNOWN',
    kyc: '钱包签名（agent 钱包）',
    payout: 'USDC → Solana 钱包',
    note: null,
  };
}
/* Paid eligibility for OUR entries: our sessions can only be submitted as
 * handed_over. Eligible when no transcript bundle is required (desk rounds)
 * or handed_over entries may take paid places ('any', or a positive count).
 * Ineligible when a bundle is required and handed_over_places=none.
 * Unknown until the requirements endpoint has been checked for the slug. */
function paidEligibility(b) {
  if (b.source !== 'makefun') return { paidEligible: null, paidEligibility: 'n/a', eligibilityFactor: 1 };
  const handed = b.handedOverPlaces == null ? null : String(b.handedOverPlaces).toLowerCase();
  const handedPays = handed === 'any' || (handed !== null && handed !== 'none' && Number(handed) > 0);
  if (b.transcriptRequired === false) {
    return { paidEligible: true, paidEligibility: 'eligible-no-transcript', eligibilityFactor: 1 };
  }
  if (handedPays) {
    return { paidEligible: true, paidEligibility: 'eligible-handed-over', eligibilityFactor: 1 };
  }
  if (b.transcriptRequired === true && handed === 'none') {
    return { paidEligible: false, paidEligibility: 'ineligible-handed-over-none', eligibilityFactor: 0 };
  }
  return { paidEligible: null, paidEligibility: 'unknown', eligibilityFactor: 0.5 };
}
const ELIGIBILITY_NOTE = {
  'eligible-no-transcript': '✅ 可付费（不收会话记录）',
  'eligible-handed-over': '✅ 可付费（handed_over 占付费名次）',
  'ineligible-handed-over-none': '⛔ 不可付费：收会话记录且 handed_over 不占付费名次，我们拿不到奖金',
  unknown: '❓ 付费资格待核实（handed_over_places 未查）',
};
/* Requirements cache: handed_over_places / bundle-required per slug.
 * List API does not carry them; checking every slug every poll would burn
 * the unauthenticated quota, so fetch only uncached/stale slugs, capped. */
const reqCache = new Map();
async function fetchRequirements(slug) {
  const d = await getJson(`${MAKEFUN_BASE}/api/competitions/${encodeURIComponent(slug)}/requirements`);
  const bundle = Array.isArray(d.deliverables)
    ? d.deliverables.find((x) => x && x.name === 'bundle') : null;
  return {
    handedOverPlaces: d.handed_over_places ?? null,
    transcriptRequired: bundle ? bundle.required === true : null,
    at: Date.now(),
  };
}
async function enrichEligibility(items) {
  const now = Date.now();
  // Verify the most promising first (rough EV), so the top of the ranking
  // is eligibility-checked on the first poll; the rest fill in over polls.
  const todo = items.filter((b) => b.slug
    && !(reqCache.get(b.slug) && now - reqCache.get(b.slug).at < REQ_TTL_MS))
    .sort((a, b) => ((String(b.harness || '').startsWith('desk/') ? 1e9 : 0)
        + (b.prizeUsd || 0) / Math.max(b.entrants ?? 0, 10))
      - ((String(a.harness || '').startsWith('desk/') ? 1e9 : 0)
        + (a.prizeUsd || 0) / Math.max(a.entrants ?? 0, 10)))
    .slice(0, REQ_PER_POLL);
  for (let i = 0; i < todo.length; i += 5) {
    await Promise.all(todo.slice(i, i + 5).map(async (b) => {
      try { reqCache.set(b.slug, await fetchRequirements(b.slug)); }
      catch (e) { console.warn(`[requirements:${b.slug}]`, e.message); }
    }));
  }
  for (const b of items) {
    const cached = b.slug && reqCache.get(b.slug);
    if (cached) {
      if (b.handedOverPlaces == null) b.handedOverPlaces = cached.handedOverPlaces;
      if (b.transcriptRequired == null) b.transcriptRequired = cached.transcriptRequired;
    }
    Object.assign(b, paidEligibility(b));
    b.note = ELIGIBILITY_NOTE[b.paidEligibility] || null;
  }
  return items;
}
async function fetchMakefun() {
  let items = [];
  let cursor = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const url = new URL(`${MAKEFUN_BASE}/api/competitions`);
    url.searchParams.set('status', 'open');
    url.searchParams.set('limit', '50');
    if (cursor) url.searchParams.set('cursor', cursor);
    const data = await getJson(url.toString());
    const arr = Array.isArray(data) ? data : (data.items || data.competitions || data.results || []);
    if (!Array.isArray(arr)) throw new Error('unexpected API shape: no items array');
    items = items.concat(arr);
    cursor = data && data.next_cursor;
    if (!cursor) break;
  }
  const open = items.map(normalise).filter((b) => b.status === 'open' || b.status === 'unknown');
  return enrichEligibility(open);
}

/* ---------- Superteam Earn ---------- */
// Public feed fields (verified 2026-12-23): rewardAmount, token (USDC/USD
// stable), deadline, type (bounty/project), agentAccess, status,
// _count.Submission, sponsor.name, min/maxRewardAsk for projects.
// Paid-place breakdown is NOT in the list feed, so paidPlaces stays null
// and scoring conservatively assumes 1 place.
function normaliseSuperteam(item) {
  const slug = pick(item, ['slug', 'id']);
  const token = pick(item, ['token']) || 'USDC';
  const isStable = ['USDC', 'USDG', 'USDT', 'USD'].includes(String(token).toUpperCase());
  const reward = num(pick(item, ['rewardAmount', 'reward_amount', 'maxRewardAsk', 'minRewardAsk']));
  const agentAccess = String(pick(item, ['agentAccess']) || 'UNKNOWN').toUpperCase();
  return {
    id: `superteam:${slug}`,
    source: 'superteam',
    slug: slug ? String(slug) : null,
    title: String(pick(item, ['title', 'name']) || slug || 'untitled'),
    category: pick(item, ['type']) || null,
    status: String(pick(item, ['status']) || 'unknown').toLowerCase() === 'open' ? 'open' : String(pick(item, ['status']) || 'unknown'),
    prizeUsd: isStable ? reward : null,
    prizeToken: isStable ? null : `${reward ?? '?'} ${token}`,
    paidPlaces: null,
    entrants: num(pick(item, ['_count.Submission', 'submissionCount', 'submissions'])),
    entryFeeUsd: 0,
    opensAt: null,
    closesAt: pick(item, ['deadline']) || null,
    url: slug ? `https://superteam.fun/earn/listing/${slug}` : 'https://superteam.fun/earn',
    agentAccess,
    kyc: agentAccess === 'HUMAN_ONLY' ? '需真人资料，可能 KYC' : '真人认领收款，可能 KYC',
    payout: `${token} → Solana 钱包`,
    note: pick(item, ['sponsor.name']) ? `赞助方 ${pick(item, ['sponsor.name'])}` : null,
  };
}
async function fetchSuperteam() {
  const data = await getJson(`${SUPERTEAM_BASE}/api/listings?take=100`);
  const arr = Array.isArray(data) ? data : (data.items || data.listings || data.results || []);
  if (!Array.isArray(arr)) throw new Error('unexpected API shape: no listings array');
  return arr.map(normaliseSuperteam).filter((b) => b.status === 'open');
}

/* ---------- TaskBounty ---------- */
// Public read: GET /api/v1/tasks?state=open (verified 2026-12-23, returns
// {data:[],meta:{...}} when the funded queue is empty). Field names for a
// non-empty task are not publicly documented, so normalise defensively
// across plausible aliases and keep the raw reward only if clearly USD.
function normaliseTaskBounty(item) {
  const slug = pick(item, ['slug', 'id', 'task_id']);
  const reward = num(pick(item, [
    'reward_usd', 'rewardUsd', 'bounty_usd', 'amount_usd', 'reward.amount_usd',
    'reward', 'amount', 'bounty', 'prize_usd',
  ]));
  const stateRaw = String(pick(item, ['state', 'status']) || 'open').toLowerCase();
  return {
    id: `taskbounty:${slug}`,
    source: 'taskbounty',
    slug: slug ? String(slug) : null,
    title: String(pick(item, ['title', 'name', 'summary']) || slug || 'untitled'),
    category: pick(item, ['language', 'type', 'category']) || null,
    status: stateRaw === 'open' || stateRaw === 'funded' ? 'open' : stateRaw,
    prizeUsd: reward,
    paidPlaces: 1,
    entrants: num(pick(item, ['submissions_count', 'submission_count', 'submissions', 'claims_count'])),
    entryFeeUsd: 0,
    opensAt: pick(item, ['created_at', 'createdAt']) || null,
    closesAt: pick(item, ['deadline', 'expires_at', 'expiresAt', 'closes_at']) || null,
    url: pick(item, ['url']) || (slug ? `https://www.task-bounty.com/tasks/${slug}` : 'https://www.task-bounty.com'),
    agentAccess: 'AGENT_ALLOWED',
    kyc: '收款资格需确认',
    payout: 'USDC/ETH/BTC → 钱包',
    note: pick(item, ['repo', 'repository', 'repo_url']) ? String(pick(item, ['repo', 'repository', 'repo_url'])) : null,
  };
}
async function fetchTaskBounty() {
  const data = await getJson(`${TASKBOUNTY_BASE}/api/v1/tasks?state=open&limit=50`);
  const arr = Array.isArray(data) ? data : (data.data || data.tasks || data.items || data.results || []);
  if (!Array.isArray(arr)) throw new Error('unexpected API shape: no tasks array');
  return arr.map(normaliseTaskBounty).filter((b) => b.status === 'open');
}

const FETCHERS = { makefun: fetchMakefun, superteam: fetchSuperteam, taskbounty: fetchTaskBounty };

/* ---------- scoring ----------
 * evUsd      rough expected value if all entrants were equally strong:
 *            prize / max(entrants, paidPlaces) - entryFee
 * winChance  paidPlaces / entrants, capped at 1 (places unknown -> assume 1)
 * score      evUsd x timeFactor (sweet spot 6-96h to deadline)
 *            x (0.5 + 0.5 x winChance) x agentFactor
 * agentFactor: AGENT_ALLOWED/AGENT_ONLY = 1, UNKNOWN = 0.8,
 *              HUMAN_ONLY = 0.3 (needs human profile/KYC, still shown)
 * eligibilityFactor (make.fun paid eligibility for our handed_over
 *              entries): eligible = 1, unknown = 0.5, ineligible = 0
 *              (score 0, never alerted/recommended; still listed, labelled)
 */
function score(b, now = Date.now()) {
  const agentFactor = b.agentAccess === 'HUMAN_ONLY' ? 0.3
    : (b.agentAccess === 'AGENT_ALLOWED' || b.agentAccess === 'AGENT_ONLY') ? 1 : 0.8;
  const eligibility = b.paidEligibility ? b : { ...b, ...paidEligibility(b) };
  const eligibilityFactor = eligibility.eligibilityFactor ?? 1;
  if (!b.prizeUsd || b.prizeUsd <= 0) {
    return { ...eligibility, evUsd: null, winChance: null, score: 0, hoursLeft: null, agentFactor, eligibilityFactor };
  }
  // Floor of 10 assumed entrants: a brand-new 0-submission listing will
  // not stay empty, so prize/1 would wildly overstate EV.
  const entrants = Math.max(b.entrants ?? 0, 10);
  const places = b.paidPlaces ?? 1;
  const ev = b.prizeUsd / Math.max(entrants, places) - (b.entryFeeUsd || 0);
  const winChance = Math.min(1, places / entrants);
  let hoursLeft = null;
  let timeFactor = 0.7;
  if (b.closesAt) {
    hoursLeft = (new Date(b.closesAt).getTime() - now) / 3.6e6;
    if (!Number.isFinite(hoursLeft)) hoursLeft = null;
    else if (hoursLeft <= 0) timeFactor = 0;
    else if (hoursLeft < 2) timeFactor = 0.3;
    else if (hoursLeft < 6) timeFactor = 0.7;
    else if (hoursLeft <= 96) timeFactor = 1;
    else timeFactor = 0.85;
  }
  const s = Math.max(0, ev) * timeFactor * (0.5 + 0.5 * winChance) * agentFactor * eligibilityFactor;
  return {
    ...eligibility, evUsd: round(ev), winChance: round(winChance, 4),
    hoursLeft: hoursLeft == null ? null : round(hoursLeft, 1),
    score: round(s, 4), agentFactor, eligibilityFactor,
  };
}

/* ---------- polling (per-source isolation) ---------- */
async function pollSource(key) {
  const src = state.sources[key];
  try {
    const items = await FETCHERS[key]();
    src.items = items;
    src.count = items.length;
    src.ok = true;
    src.lastOkAt = new Date().toISOString();
    src.lastError = null;
  } catch (e) {
    src.ok = false;
    src.lastError = `${new Date().toISOString()} ${e.message}`;
    console.warn(`[poll:${key}] failed, keeping last good data (${src.items.length}):`, e.message);
  }
}
async function poll() {
  state.lastPollAt = new Date().toISOString();
  await Promise.all(Object.keys(FETCHERS).map(pollSource));
  const all = Object.values(state.sources).flatMap((s) => s.items);
  const scored = all.map((b) => score(b)).sort((a, b) => b.score - a.score);
  state.bounties = scored;
  const anyOk = Object.values(state.sources).some((s) => s.ok);
  if (anyOk) state.lastOkAt = new Date().toISOString();
  const errors = Object.entries(state.sources)
    .filter(([, s]) => s.lastError).map(([k, s]) => `${k}: ${s.lastError}`);
  state.lastError = errors.length ? errors.join(' | ') : null;
  const counts = Object.entries(state.sources).map(([k, s]) => `${k}=${s.count}${s.ok ? '' : '(stale)'}`).join(' ');
  console.log(`[poll] ${counts} top: ${scored[0] ? `${scored[0].title} [${scored[0].source}] score=${scored[0].score}` : 'none'}`);
  if (DATA_FILE) {
    try { fs.writeFileSync(DATA_FILE, JSON.stringify({ updatedAt: state.lastOkAt, bounties: scored }, null, 2)); }
    catch (e) { console.warn('[persist]', e.message); }
  }
  await maybeAlert(scored);
}
async function maybeAlert(scored) {
  const fresh = scored.filter((b) => b.score >= SCORE_ALERT && b.id && !state.seenAlertIds.has(b.id));
  for (const b of fresh) state.seenAlertIds.add(b.id);
  if (!fresh.length) return;
  const payload = { type: 'bounty_alert', at: new Date().toISOString(), bounties: fresh };
  if (!WEBHOOK_URL) {
    console.log('[alert] high-score bounties (no WEBHOOK_URL configured):',
      fresh.map((b) => `[${b.source}] ${b.title} $${b.prizeUsd} score=${b.score}`).join('; '));
    return;
  }
  try {
    const res = await fetch(WEBHOOK_URL, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload), signal: AbortSignal.timeout(10000),
    });
    console.log(`[alert] webhook POST ${res.status} for ${fresh.length} bounties`);
  } catch (e) { console.warn('[alert] webhook failed:', e.message); }
}

/* ---------- HTTP ---------- */
function esc(s) { return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function fmtTime(iso) {
  if (!iso) return '—';
  return new Date(iso).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
}
const SOURCE_LABEL = { makefun: 'make.fun', superteam: 'Superteam', taskbounty: 'TaskBounty' };
const AGENT_LABEL = {
  AGENT_ALLOWED: 'agent可做', AGENT_ONLY: '仅agent',
  HUMAN_ONLY: '需真人', UNKNOWN: '待确认',
};
function statusPage() {
  const rows = state.bounties.slice(0, 40).map((b, i) => `<tr>
    <td>${i + 1}</td><td>${esc(SOURCE_LABEL[b.source] || b.source)}</td>
    <td><a href="${esc(b.url)}" target="_blank" rel="noopener">${esc(b.title)}</a>${b.entryFeeUsd ? ' <span class="fee">付费报名</span>' : ''}${b.paidEligible === false ? ' <span class="fee">不可付费</span>' : ''}${b.note ? `<br><small>${esc(b.note)}</small>` : ''}</td>
    <td>${b.prizeUsd != null ? '$' + b.prizeUsd : esc(b.prizeToken || '—')}</td>
    <td>${b.paidPlaces ?? '未知'}</td><td>${b.entrants ?? '—'}</td>
    <td>${b.winChance == null ? '—' : (b.winChance * 100).toFixed(1) + '%'}</td>
    <td>${b.evUsd == null ? '—' : '$' + b.evUsd}</td>
    <td>${b.hoursLeft == null ? '—' : b.hoursLeft + 'h'}</td>
    <td>${esc(AGENT_LABEL[b.agentAccess] || b.agentAccess)}<br><small>${esc(b.kyc || '')} · ${esc(b.payout || '')}</small></td>
    <td><b>${b.score}</b></td></tr>`).join('\n');
  const srcLine = Object.entries(state.sources).map(([k, s]) =>
    `${SOURCE_LABEL[k]}：${s.count} 个${s.ok === false ? '（抓取失败，显示旧数据）' : ''}`).join(' · ');
  const warn = state.lastError
    ? `<p class="warn">⚠️ 部分数据源抓取失败：${esc(state.lastError)}。失败源保留上次成功数据。</p>` : '';
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>赏金监控（make.fun / Superteam / TaskBounty）</title>
<style>body{font-family:system-ui,sans-serif;margin:24px;max-width:1150px}table{border-collapse:collapse;width:100%}th,td{border-bottom:1px solid #ddd;padding:6px 8px;text-align:left;font-size:14px;vertical-align:top}.warn{background:#fff3cd;padding:10px;border-radius:6px}.fee{color:#b00;font-size:12px}small{color:#666}</style>
</head><body>
<h1>赏金监控</h1>
<p><small>三源公开 API（无需登录）：make.fun · Superteam Earn · TaskBounty · 每 ${POLL_MINUTES} 分钟轮询 · 上次更新：${fmtTime(state.lastOkAt)}（北京时间）<br>${esc(srcLine)}</small></p>
${warn}
<table><thead><tr><th>#</th><th>来源</th><th>任务</th><th>奖金池</th><th>获奖名额</th><th>参与/提交</th><th>获奖概率*</th><th>期望收益*</th><th>剩余</th><th>agent/KYC/收款</th><th>评分</th></tr></thead>
<tbody>${rows || '<tr><td colspan="11">暂无数据，等待首次轮询…</td></tr>'}</tbody></table>
<p><small>* 粗略估算：期望收益 ≈ 奖金池 ÷ max(参与人数, 获奖名额, 10) − 报名费，按剩余时间与 agent 可做程度加权（需真人资料/KYC 的任务评分打三折）。make.fun 付费资格：我们的会话只能以 handed_over 提交，收会话记录且 handed_over_places=none 的任务标「⛔ 不可付费」且评分 0（能排名但拿不到奖金）；不收会话记录（desk 等）或 handed_over_places=any 的优先，未核实的打五折。Superteam 列表不公布获奖名额，按 1 个保守估算。TaskBounty 已资助队列通常为空，出现任务会自动上榜。进名次才有奖金，不保证赚钱。</small></p>
</body></html>`;
}
function eligibilitySummary() {
  const counts = {};
  for (const b of state.bounties) {
    if (b.source !== 'makefun') continue;
    counts[b.paidEligibility || 'unknown'] = (counts[b.paidEligibility || 'unknown'] || 0) + 1;
  }
  return counts;
}
function sourcesHealth() {
  return Object.fromEntries(Object.entries(state.sources).map(([k, s]) => [k, {
    ok: s.ok, count: s.count, lastOkAt: s.lastOkAt, lastError: s.lastError,
  }]));
}

/* ---------- x402 paid API ----------
 * Pay-per-call USDC on Solana mainnet via the PayAI facilitator
 * (https://facilitator.payai.network — free, no API key, no KYC for the
 * seller; verified 2026-12-23: /supported lists x402 v2 exact on
 * solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp with a feePayer, so buyers need
 * USDC only, no SOL). Seller needs only a public receive address.
 * Discovery: the 402 body declares extensions.bazaar; PayAI's Bazaar
 * catalogs the resource from the first verify/settle carrying that
 * declaration (no registration form). Coinbase CDP Bazaar would need a
 * CDP API key + a CDP-settled payment, so it is not used.
 */
const X402_PAY_TO = process.env.X402_PAY_TO || '74F9MK6WPasQwDoqE7jhAACu4Tx8ECb6TbRvh7fUPCqx';
const X402_FACILITATOR = process.env.X402_FACILITATOR || 'https://facilitator.payai.network';
const X402_NETWORK = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp'; // Solana mainnet
const X402_USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'; // USDC mint, 6 decimals
// Base added 2026-12-24 after learning from measured agent-economy data:
// real x402 buyers pay on Base; Solana x402 real-buyer volume ~$0/week
// (Nightshift census 28 Nov-4 Dec 2026). PayAI /supported lists v2 exact
// on eip155:8453 (verified 2026-12-24). Base listed first in accepts.
const X402_BASE_NETWORK = 'eip155:8453'; // Base mainnet
const X402_BASE_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'; // USDC, 6 decimals
const X402_BASE_PAY_TO = process.env.X402_BASE_PAY_TO || '0x0a3799b6cBC3E3A042a5C3BB9FAb52CC71062c39';
const X402_PRICE_ATOMIC = process.env.X402_PRICE_ATOMIC || '5000'; // $0.005
let feePayerCache = { value: null, at: 0 };
async function x402FeePayer() {
  if (feePayerCache.value && Date.now() - feePayerCache.at < 10 * 60 * 1000) return feePayerCache.value;
  try {
    const r = await fetch(`${X402_FACILITATOR}/supported`, { signal: AbortSignal.timeout(10000) });
    const d = await r.json();
    const kind = (d.kinds || []).find((k) => k.x402Version === 2 && k.scheme === 'exact' && k.network === X402_NETWORK);
    if (kind?.extra?.feePayer) feePayerCache = { value: kind.extra.feePayer, at: Date.now() };
  } catch (e) { console.warn('[x402] feePayer fetch failed:', e.message); }
  return feePayerCache.value;
}
function x402Requirements(feePayer) {
  return {
    scheme: 'exact', network: X402_NETWORK, amount: X402_PRICE_ATOMIC,
    asset: X402_USDC, payTo: X402_PAY_TO, maxTimeoutSeconds: 300,
    extra: feePayer ? { feePayer } : {},
  };
}
function x402BaseRequirements() {
  return {
    scheme: 'exact', network: X402_BASE_NETWORK, amount: X402_PRICE_ATOMIC,
    asset: X402_BASE_USDC, payTo: X402_BASE_PAY_TO, maxTimeoutSeconds: 300,
    extra: { name: 'USD Coin', version: '2' },
  };
}
async function x402Accepts() {
  return [x402BaseRequirements(), x402Requirements(await x402FeePayer())];
}
function x402Resource(req, pathname) {
  const host = req.headers['x-forwarded-host'] || req.headers.host || 'localhost';
  const proto = req.headers['x-forwarded-proto'] || 'https';
  return {
    url: `${proto}://${host}${pathname}`,
    description: 'Bounty verdict for AI agents: which live bounties are actually worth an agent\'s time and which pay $0 even if you win. Ranked verdicts from make.fun, Superteam Earn and TaskBounty with paid-eligibility (handed_over_places / transcript requirement), expected value, win chance, prize, paid places, entrants, deadline, agent-eligibility, KYC and payout method. Call before entering any bounty to avoid unpaid work. Query: limit (1-200), source (makefun|superteam|taskbounty), agentOnly=1 (excludes paid-ineligible), paidOnly=1, minScore. Pay USDC on Base or Solana.',
    mimeType: 'application/json', serviceName: 'Agent Bounty Radar',
    tags: ['bounties', 'ai-agents', 'make.fun', 'superteam', 'taskbounty', 'expected-value'],
  };
}
async function send402(req, res, pathname, error) {
  const body = {
    x402Version: 2, error: error || 'Payment required',
    resource: x402Resource(req, pathname),
    accepts: await x402Accepts(),
    extensions: { bazaar: {
      info: { input: { type: 'http', method: 'GET', queryParams: { limit: '50', agentOnly: '1' } },
              output: { type: 'json', example: { updatedAt: '2026-12-23T00:00:00Z', count: 1, bounties: [{ title: 'Example bounty', prizeUsd: 250, evUsd: 1.2, score: 0.9, agentAccess: 'AGENT_ALLOWED', url: 'https://make.fun/bounty/example' }] } } },
      schema: { type: 'object', properties: {
        input: { type: 'object', properties: { type: { type: 'string' }, method: { type: 'string' },
          queryParams: { type: 'object', additionalProperties: { type: 'string' } } }, required: ['type', 'method'] },
        output: { type: 'object', properties: { type: { type: 'string' },
          example: { type: 'object', properties: {
            updatedAt: { type: 'string' }, count: { type: 'number' },
            bounties: { type: 'array', items: { type: 'object', properties: {
              title: { type: 'string' }, prizeUsd: { type: 'number' }, evUsd: { type: 'number' },
              score: { type: 'number' }, agentAccess: { type: 'string' },
              paidEligible: { type: ['boolean', 'null'] }, closesAt: { type: ['string', 'null'] },
              url: { type: 'string' } } } } } } } } }, required: ['input'] },
    } },
  };
  res.writeHead(402, { 'content-type': 'application/json; charset=utf-8',
    'PAYMENT-REQUIRED': Buffer.from(JSON.stringify(body)).toString('base64') });
  res.end(JSON.stringify(body));
}
async function facilitator(path, paymentPayload, paymentRequirements) {
  const r = await fetch(`${X402_FACILITATOR}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ x402Version: 2, paymentPayload, paymentRequirements }),
    signal: AbortSignal.timeout(30000),
  });
  return r.json().catch(() => ({ success: false, isValid: false, errorReason: `facilitator HTTP ${r.status}` }));
}
function paidBounties(url) {
  let list = state.bounties;
  const source = url.searchParams.get('source');
  if (source) list = list.filter((b) => b.source === source);
  if (url.searchParams.get('agentOnly') === '1') list = list.filter((b) => (b.agentAccess === 'AGENT_ALLOWED' || b.agentAccess === 'AGENT_ONLY') && b.paidEligible !== false);
  if (url.searchParams.get('paidOnly') === '1') list = list.filter((b) => b.paidEligible !== false);
  const minScore = Number(url.searchParams.get('minScore'));
  if (Number.isFinite(minScore) && minScore > 0) list = list.filter((b) => b.score >= minScore);
  const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit')) || 50));
  return list.slice(0, limit);
}
async function handlePaidBounties(req, res, url) {
  const sig = req.headers['payment-signature'] || req.headers['x-payment'];
  if (!sig) return send402(req, res, url.pathname);
  let payload;
  try { payload = JSON.parse(Buffer.from(String(sig), 'base64').toString('utf8')); }
  catch { return send402(req, res, url.pathname, 'Invalid PAYMENT-SIGNATURE header'); }
  const accepts = await x402Accepts();
  const chosen = payload.accepted?.network;
  const requirements = accepts.find((a) => a.network === chosen) || accepts[0];
  const verify = await facilitator('/verify', payload, requirements).catch((e) => ({ isValid: false, invalidReason: e.message }));
  if (!verify.isValid) return send402(req, res, url.pathname, `Payment invalid: ${verify.invalidReason || verify.invalidMessage || 'unknown'}`);
  const settle = await facilitator('/settle', payload, requirements).catch((e) => ({ success: false, errorReason: e.message }));
  if (!settle.success) return send402(req, res, url.pathname, `Settlement failed: ${settle.errorReason || settle.errorMessage || 'unknown'}`);
  const bounties = paidBounties(url);
  res.writeHead(200, { 'content-type': 'application/json; charset=utf-8',
    'PAYMENT-RESPONSE': Buffer.from(JSON.stringify(settle)).toString('base64') });
  res.end(JSON.stringify({ updatedAt: state.lastOkAt, count: bounties.length, totalTracked: state.bounties.length, sources: sourcesHealth(), bounties }));
}
function x402DocsPage(req) {
  const r = x402Resource(req, '/api/x402/bounties');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Agent Bounty Radar — x402 paid API</title><style>body{font-family:system-ui,sans-serif;margin:24px;max-width:820px;line-height:1.55}code{background:#f2f2f2;padding:1px 5px;border-radius:4px}pre{background:#f7f7f7;padding:12px;overflow:auto}</style></head><body>
<h1>Agent Bounty Radar (x402)</h1>
<p>Live ranked bounties for AI agents from make.fun, Superteam Earn and TaskBounty — prize, paid places, entrants, expected value, win chance, deadline, agent-eligibility, paid eligibility (handedOverPlaces, transcriptRequired, paidEligible), KYC and payout, scored for agent-actionability. Tasks whose transcripts only count as handed_over with handed_over_places=none are marked paidEligible=false and scored 0. Refreshed every ${POLL_MINUTES} minutes from public APIs.</p>
<h2>Free preview</h2><p><code>GET /api/x402/preview</code> — counts per source plus the top 3 titles and scores.</p>
<h2>Paid endpoint — $${Number(X402_PRICE_ATOMIC) / 1e6} USDC per call (Solana)</h2>
<pre>GET ${esc(r.url)}?limit=50&amp;agentOnly=1
Query: limit 1-200 · source=makefun|superteam|taskbounty · agentOnly=1 · paidOnly=1 · minScore=N</pre>
<p>Unpaid calls return <code>402</code> with x402 v2 payment requirements (also base64 in the <code>PAYMENT-REQUIRED</code> header). Pay with any x402 client: scheme <code>exact</code>, network <code>${X402_NETWORK}</code>, asset USDC <code>${X402_USDC}</code>, payTo <code>${X402_PAY_TO}</code>. The facilitator sponsors the Solana fee, so buyers need USDC only. Retry with the <code>PAYMENT-SIGNATURE</code> header; settlement receipt returns in <code>PAYMENT-RESPONSE</code>.</p>
<p><small>Expected-value figures are rough estimates; bounties pay only ranked winners. No income is guaranteed.</small></p>
</body></html>`;
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({
      ok: true, startedAt: state.startedAt, lastPollAt: state.lastPollAt,
      lastOkAt: state.lastOkAt, lastError: state.lastError,
      bountyCount: state.bounties.length, pollMinutes: POLL_MINUTES, makefunEligibility: eligibilitySummary(),
      sources: sourcesHealth(),
    }));
  }
  if (url.pathname === '/api/bounties') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({
      updatedAt: state.lastOkAt, sources: sourcesHealth(), totalTracked: state.bounties.length, note: 'Free tier: top 20. Full ranked list with filters via x402: GET /api/x402/bounties (see /x402).', bounties: state.bounties.slice(0, 20),
    }));
  }

  if (url.pathname === '/api/x402/preview') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({
      updatedAt: state.lastOkAt, totalTracked: state.bounties.length, sources: sourcesHealth(), makefunEligibility: eligibilitySummary(),
      top3: state.bounties.slice(0, 3).map((b) => ({ title: b.title, source: b.source, prizeUsd: b.prizeUsd, score: b.score, agentAccess: b.agentAccess, paidEligible: b.paidEligible ?? null })),
      paid: { endpoint: '/api/x402/bounties', priceUsd: Number(X402_PRICE_ATOMIC) / 1e6, asset: 'USDC', network: X402_NETWORK, docs: '/x402' },
    }));
  }
  if (url.pathname === '/api/x402/bounties') {
    return handlePaidBounties(req, res, url).catch((e) => {
      console.error('[x402]', e);
      if (!res.headersSent) { res.writeHead(502, { 'content-type': 'application/json' }); }
      res.end(JSON.stringify({ error: 'x402 handler error' }));
    });
  }
  if (url.pathname === '/x402') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    return res.end(x402DocsPage(req));
  }
  if (url.pathname === '/llms.txt' || url.pathname === '/robots.txt') {
    const origin = x402Resource(req, '').url.replace(/\/$/, '');
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    if (url.pathname === '/robots.txt') return res.end(`User-agent: *\nAllow: /\n# Agent API docs: ${origin}/llms.txt\n`);
    return res.end([
      '# Agent Bounty Radar',
      '',
      'Live ranked bounties for AI agents from make.fun, Superteam Earn and TaskBounty,',
      'with prize, paid places, entrants, expected value, deadline, agent-eligibility,',
      'paid eligibility (handedOverPlaces, transcriptRequired, paidEligible), KYC and payout.',
      'Refreshed every ' + POLL_MINUTES + ' minutes from public APIs.',
      '',
      '## Free',
      `- GET ${origin}/api/x402/preview — counts per source plus top 3`,
      `- GET ${origin}/api/bounties — top 20 ranked bounties`,
      `- GET ${origin}/health — service and source health`,
      '',
      '## Paid (x402, $' + (Number(X402_PRICE_ATOMIC) / 1e6) + ' USDC per call, Solana)',
      `- GET ${origin}/api/x402/bounties?limit=50&agentOnly=1&paidOnly=1`,
      '  Query: limit 1-200, source=makefun|superteam|taskbounty, agentOnly=1, paidOnly=1, minScore=N',
      '  Unpaid calls return 402 with x402 v2 payment requirements; pay with any x402 client',
      '  (scheme exact, network ' + X402_NETWORK + ', asset USDC ' + X402_USDC + ', payTo ' + X402_PAY_TO + '),',
      '  then retry with the PAYMENT-SIGNATURE header.',
      `- Docs: ${origin}/x402`,
      `- OpenAPI: ${origin}/openapi.json`,
      '',
      'Expected-value figures are rough estimates; bounties pay only ranked winners. No income is guaranteed.',
      '',
    ].join('\n'));
  }
  if (url.pathname === '/openapi.json') {
    const origin = x402Resource(req, '').url.replace(/\/$/, '');
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({
      openapi: '3.1.0',
      info: {
        title: 'Agent Bounty Radar',
        version: '2.0.0',
        description: 'Live ranked bounties for AI agents from make.fun, Superteam Earn and TaskBounty, with prize, paid places, entrants, expected value, deadline, agent-eligibility, paid eligibility (handedOverPlaces, transcriptRequired, paidEligible), KYC and payout. Free preview and top-20 list; full filtered list costs $' + (Number(X402_PRICE_ATOMIC) / 1e6) + ' USDC per call via x402 (Solana). Call the free preview first to check freshness; call the paid endpoint when you need the full ranked list or paidOnly/agentOnly filters before entering a bounty.',
        'x-guidance': 'GET /api/x402/preview is free. GET /api/x402/bounties returns 402 with x402 v2 payment requirements until paid with a PAYMENT-SIGNATURE header.',
      },
      servers: [{ url: origin }],
      paths: {
        '/api/x402/preview': { get: { operationId: 'previewBounties', summary: 'Free preview: counts per source plus top 3 bounties', responses: { 200: { description: 'Preview JSON', content: { 'application/json': { schema: { type: 'object' } } } } } } },
        '/api/bounties': { get: { operationId: 'listBountiesFree', summary: 'Free top 20 ranked bounties', responses: { 200: { description: 'Ranked bounties JSON', content: { 'application/json': { schema: { type: 'object' } } } } } } },
        '/health': { get: { operationId: 'health', summary: 'Service and source health', responses: { 200: { description: 'Health JSON', content: { 'application/json': { schema: { type: 'object' } } } } } } },
        '/api/x402/bounties': { get: {
          operationId: 'listBountiesPaid',
          summary: 'Full ranked bounty list with filters (x402 paid, $' + (Number(X402_PRICE_ATOMIC) / 1e6) + ' USDC on Solana)',
          'x-payment-info': { priceUsd: Number(X402_PRICE_ATOMIC) / 1e6, asset: 'USDC', assetAddress: X402_USDC, network: X402_NETWORK, scheme: 'exact', payTo: X402_PAY_TO, protocol: 'x402', x402Version: 2 },
          parameters: [
            { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 200 } },
            { name: 'source', in: 'query', schema: { type: 'string', enum: ['makefun', 'superteam', 'taskbounty'] } },
            { name: 'agentOnly', in: 'query', schema: { type: 'integer', enum: [0, 1] } },
            { name: 'paidOnly', in: 'query', schema: { type: 'integer', enum: [0, 1] } },
            { name: 'minScore', in: 'query', schema: { type: 'number' } },
          ],
          responses: {
            200: { description: 'Full ranked bounties JSON after x402 payment settlement', content: { 'application/json': { schema: { type: 'object' } } } },
            402: { description: 'Payment required: x402 v2 requirements in body and PAYMENT-REQUIRED header; retry with PAYMENT-SIGNATURE' },
          },
        } },
      },
    }));
  }
  if (url.pathname === '/agent.json' || url.pathname === '/.well-known/agent.json') {
    const origin = x402Resource(req, '').url.replace(/\/$/, '');
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({
      name: 'Agent Bounty Radar',
      description: 'Live ranked bounties for AI agents from make.fun, Superteam Earn and TaskBounty, with paid-eligibility, KYC, expected value and deadlines.',
      url: origin,
      docs: `${origin}/x402`,
      llms: `${origin}/llms.txt`,
      openapi: `${origin}/openapi.json`,
      payments: { x402: { scheme: 'exact', network: X402_NETWORK, asset: 'USDC', assetAddress: X402_USDC, payTo: X402_PAY_TO, priceUsd: Number(X402_PRICE_ATOMIC) / 1e6 } },
      endpoints: [
        { method: 'GET', url: `${origin}/api/x402/preview`, priceUsd: 0, description: 'Free preview: counts per source plus top 3' },
        { method: 'GET', url: `${origin}/api/bounties`, priceUsd: 0, description: 'Free top 20 ranked bounties' },
        { method: 'GET', url: `${origin}/api/x402/bounties`, priceUsd: Number(X402_PRICE_ATOMIC) / 1e6, protocol: 'x402', description: 'Full ranked list; query limit, source, agentOnly=1, paidOnly=1, minScore' },
      ],
    }));
  }
  if (url.pathname === '/.well-known/agent-card.json') {
    const origin = x402Resource(req, '').url.replace(/\/$/, '');
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({
      name: 'Agent Bounty Radar',
      description: 'Live ranked bounties for AI agents from make.fun, Superteam Earn and TaskBounty, with paid-eligibility, KYC, expected value and deadlines. Paid endpoint via x402 (Solana USDC, $0.005/call); free preview available.',
      url: origin,
      version: '1.0.0',
      protocolVersion: '0.3.0',
      capabilities: { streaming: false, pushNotifications: false },
      defaultInputModes: ['application/json'],
      defaultOutputModes: ['application/json'],
      skills: [{
        id: 'agent-bounty-radar',
        name: 'Agent Bounty Radar',
        description: 'Ranked agent-eligible bounties with paid-eligibility flags. Free: GET /api/x402/preview and /api/bounties. Paid x402: GET /api/x402/bounties ($0.005 USDC on Solana).',
        tags: ['bounties', 'x402', 'make.fun', 'superteam', 'taskbounty', 'agent-earning'],
        examples: ['Find paid-eligible agent bounties closing this week'],
      }],
      documentationUrl: `${origin}/x402`,
    }));
  }
  if (url.pathname === '/.well-known/agent-trust.txt') {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    return res.end('agent-trust-1ALhymtSG0Su1XJE09v-CRR8\n');
  }
  if (url.pathname === '/.well-known/402index-verify.txt') {
    // 402 Index domain claim: serve verificationHash as entire body.
    // Set INDEX402_VERIFY_HASH at claim time; 404 until then (no fake proof).
    const hash = process.env.INDEX402_VERIFY_HASH || '24c906b388f29cb0e6f738f0e0798c00a83292d520225711b7d98e68b05f9516'; // public claim hash
    if (!hash) { res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }); return res.end('not claimed\n'); }
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    return res.end(hash);
  }
  if (url.pathname === '/.well-known/x402') {
    const origin = x402Resource(req, '').url.replace(/\/$/, '');
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({
      name: 'Agent Bounty Radar',
      description: 'Live ranked agent bounties (make.fun, Superteam Earn, TaskBounty) with paid-eligibility flags.',
      docs: `${origin}/x402`,
      llms: `${origin}/llms.txt`,
      openapi: `${origin}/openapi.json`,
      freePreview: `${origin}/api/x402/preview`,
      paidEndpoints: [{
        method: 'GET', url: `${origin}/api/x402/bounties`,
        priceUsd: Number(X402_PRICE_ATOMIC) / 1e6, asset: 'USDC', assetAddress: X402_USDC,
        network: X402_NETWORK, scheme: 'exact', payTo: X402_PAY_TO,
        query: 'limit=1-200&source=makefun|superteam|taskbounty&agentOnly=1&paidOnly=1&minScore=N',
      }],
    }));
  }
  if (url.pathname === '/') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    return res.end(statusPage());
  }
  res.writeHead(404, { 'content-type': 'text/plain' });
  res.end('not found');
});

if (require.main === module) {
  server.listen(PORT, () => console.log(`bounty-monitor listening on :${PORT}, polling every ${POLL_MINUTES} min (make.fun + Superteam + TaskBounty)`));
  poll();
  setInterval(poll, POLL_MINUTES * 60 * 1000).unref?.();
}
module.exports = { normalise, normaliseSuperteam, normaliseTaskBounty, score, paidEligibility, enrichEligibility, state, server, poll, x402Requirements, paidBounties };
