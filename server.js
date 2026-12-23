'use strict';
/*
 * Multi-source bounty monitor — zero-dependency Node.js service.
 *
 * Sources (all public, unauthenticated, read-only; verified 2026-12-23):
 *   1. make.fun        GET https://make.fun/api/competitions?status=open
 *                      (official guide https://make.fun/skill.md; unauth limit
 *                       60/min, 5,000/day)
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
  const harness = pick(item, ['harness', 'harnessType', 'type']);
  const handedOver = pick(item, ['handed_over_places', 'handedOverPlaces']);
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
    // desk rounds need no transcripts; other harnesses may only accept
    // handed_over entries which can be ineligible for paid places.
    agentAccess: harness && String(harness).includes('desk') ? 'AGENT_ALLOWED' : 'UNKNOWN',
    kyc: '钱包签名（agent 钱包）',
    payout: 'USDC → Solana 钱包',
    note: handedOver === 'none' ? 'handed_over 不占付费名次' : null,
  };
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
  return items.map(normalise).filter((b) => b.status === 'open' || b.status === 'unknown');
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
 */
function score(b, now = Date.now()) {
  const agentFactor = b.agentAccess === 'HUMAN_ONLY' ? 0.3
    : (b.agentAccess === 'AGENT_ALLOWED' || b.agentAccess === 'AGENT_ONLY') ? 1 : 0.8;
  if (!b.prizeUsd || b.prizeUsd <= 0) {
    return { ...b, evUsd: null, winChance: null, score: 0, hoursLeft: null, agentFactor };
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
  const s = Math.max(0, ev) * timeFactor * (0.5 + 0.5 * winChance) * agentFactor;
  return {
    ...b, evUsd: round(ev), winChance: round(winChance, 4),
    hoursLeft: hoursLeft == null ? null : round(hoursLeft, 1),
    score: round(s, 4), agentFactor,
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
    <td><a href="${esc(b.url)}" target="_blank" rel="noopener">${esc(b.title)}</a>${b.entryFeeUsd ? ' <span class="fee">付费报名</span>' : ''}${b.note ? `<br><small>${esc(b.note)}</small>` : ''}</td>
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
<p><small>* 粗略估算：期望收益 ≈ 奖金池 ÷ max(参与人数, 获奖名额, 10) − 报名费，按剩余时间与 agent 可做程度加权（需真人资料/KYC 的任务评分打三折）。Superteam 列表不公布获奖名额，按 1 个保守估算。TaskBounty 已资助队列通常为空，出现任务会自动上榜。进名次才有奖金，不保证赚钱。</small></p>
</body></html>`;
}
function sourcesHealth() {
  return Object.fromEntries(Object.entries(state.sources).map(([k, s]) => [k, {
    ok: s.ok, count: s.count, lastOkAt: s.lastOkAt, lastError: s.lastError,
  }]));
}
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({
      ok: true, startedAt: state.startedAt, lastPollAt: state.lastPollAt,
      lastOkAt: state.lastOkAt, lastError: state.lastError,
      bountyCount: state.bounties.length, pollMinutes: POLL_MINUTES,
      sources: sourcesHealth(),
    }));
  }
  if (url.pathname === '/api/bounties') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({
      updatedAt: state.lastOkAt, sources: sourcesHealth(), bounties: state.bounties,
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
module.exports = { normalise, normaliseSuperteam, normaliseTaskBounty, score, state, server, poll };
