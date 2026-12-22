'use strict';
/*
 * make.fun bounty monitor — zero-dependency Node.js service.
 *
 * Data source: the public, unauthenticated make.fun API
 *   GET https://make.fun/api/competitions?status=open
 * documented in the official agent guide (https://make.fun/skill.md).
 * Unauthenticated rate limit is 60/min and 5,000/day; this service polls
 * once every POLL_MINUTES (default 20) and follows at most MAX_PAGES pages,
 * i.e. well under 1% of the daily budget. No login, no API key, no secrets.
 *
 * Env:
 *   PORT          HTTP port (Railway sets this automatically)
 *   POLL_MINUTES  polling interval in minutes (default 20, min 5)
 *   WEBHOOK_URL   optional; POST JSON when a new high-score bounty appears
 *   SCORE_ALERT   score threshold for webhook alerts (default 1.0)
 *   DATA_FILE     optional path to persist last results as JSON
 */
const http = require('node:http');
const fs = require('node:fs');

const PORT = Number(process.env.PORT || 3000);
const POLL_MINUTES = Math.max(5, Number(process.env.POLL_MINUTES || 20));
const WEBHOOK_URL = process.env.WEBHOOK_URL || '';
const SCORE_ALERT = Number(process.env.SCORE_ALERT || 1.0);
const DATA_FILE = process.env.DATA_FILE || '';
const API_BASE = process.env.MAKEFUN_API_BASE || 'https://make.fun';
const MAX_PAGES = 3;

const state = {
  startedAt: new Date().toISOString(),
  lastPollAt: null,
  lastOkAt: null,
  lastError: null,
  source: `${API_BASE}/api/competitions?status=open`,
  bounties: [],
  seenAlertSlugs: new Set(),
};

/* ---------- field normalisation (API fields vary by bounty type) ---------- */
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
  const close = pick(item, ['close.slots']);
  return num(close);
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
  const places = paidPlaces(item);
  const closesAt = pick(item, [
    'deadlines.entries_close', 'entries_close', 'closes_at', 'close_at',
    'deadline', 'ends_at', 'entry_deadline',
  ]);
  const opensAt = pick(item, ['publishedAt', 'opens_at', 'starts_at', 'open_at', 'created_at']);
  const entryFee = num(pick(item, ['entryFeeUsd', 'entry_fee_usd', 'entry_fee.amount_usd', 'fee_usd']));
  return {
    slug: slug ? String(slug) : null,
    title: String(title),
    category: pick(item, ['category']) || null,
    status,
    prizeUsd,
    paidPlaces: places,
    entrants,
    entryFeeUsd: entryFee,
    opensAt: opensAt || null,
    closesAt: closesAt || null,
    url: slug ? `https://make.fun/bounty/${slug}` : 'https://make.fun',
  };
}

/* ---------- scoring ----------
 * evUsd      rough expected value if all entrants were equally strong:
 *            prize / max(entrants, paidPlaces)  (before any entry fee)
 * winChance  paidPlaces / entrants, capped at 1
 * score      evUsd weighted by time left: sweet spot 6h..96h to deadline;
 *            nearly-closed or far-future bounties are discounted.
 * Paid-entry bounties are penalised by their fee and flagged.
 */
function score(b, now = Date.now()) {
  if (!b.prizeUsd || b.prizeUsd <= 0) return { ...b, evUsd: null, winChance: null, score: 0, hoursLeft: null };
  const entrants = Math.max(b.entrants ?? 0, 1);
  const places = b.paidPlaces ?? 1;
  const ev = b.prizeUsd / Math.max(entrants, places) - (b.entryFeeUsd || 0);
  const winChance = Math.min(1, places / entrants);
  let hoursLeft = null;
  let timeFactor = 0.7; // unknown deadline: mild discount
  if (b.closesAt) {
    hoursLeft = (new Date(b.closesAt).getTime() - now) / 3.6e6;
    if (!Number.isFinite(hoursLeft)) { hoursLeft = null; }
    else if (hoursLeft <= 0) timeFactor = 0;
    else if (hoursLeft < 2) timeFactor = 0.3;
    else if (hoursLeft < 6) timeFactor = 0.7;
    else if (hoursLeft <= 96) timeFactor = 1;
    else timeFactor = 0.85;
  }
  const s = Math.max(0, ev) * timeFactor * (0.5 + 0.5 * winChance);
  return { ...b, evUsd: round(ev), winChance: round(winChance, 4), hoursLeft: hoursLeft == null ? null : round(hoursLeft, 1), score: round(s, 4) };
}
function round(n, d = 2) { const f = 10 ** d; return Math.round(n * f) / f; }

/* ---------- polling ---------- */
async function fetchPage(cursor) {
  const url = new URL(`${API_BASE}/api/competitions`);
  url.searchParams.set('status', 'open');
  url.searchParams.set('limit', '50');
  if (cursor) url.searchParams.set('cursor', cursor);
  const res = await fetch(url, {
    headers: { accept: 'application/json', 'user-agent': 'makefun-bounty-monitor/1.0 (personal, low-frequency)' },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url.pathname}`);
  return res.json();
}
async function poll() {
  state.lastPollAt = new Date().toISOString();
  try {
    let items = [];
    let cursor = null;
    for (let page = 0; page < MAX_PAGES; page++) {
      const data = await fetchPage(cursor);
      const arr = Array.isArray(data) ? data : (data.items || data.competitions || data.results || []);
      if (!Array.isArray(arr)) throw new Error('unexpected API shape: no items array');
      items = items.concat(arr);
      cursor = data && data.next_cursor;
      if (!cursor) break;
    }
    const scored = items.map(normalise).map((b) => score(b))
      .filter((b) => b.status === 'open' || b.status === 'unknown')
      .sort((a, b) => b.score - a.score);
    state.bounties = scored;
    state.lastOkAt = new Date().toISOString();
    state.lastError = null;
    console.log(`[poll] ${items.length} open bounties, top: ${scored[0] ? `${scored[0].title} score=${scored[0].score}` : 'none'}`);
    if (DATA_FILE) {
      try { fs.writeFileSync(DATA_FILE, JSON.stringify({ updatedAt: state.lastOkAt, bounties: scored }, null, 2)); }
      catch (e) { console.warn('[persist]', e.message); }
    }
    await maybeAlert(scored);
  } catch (e) {
    state.lastError = `${new Date().toISOString()} ${e.message}`;
    console.warn('[poll] failed, keeping last good data:', e.message);
  }
}
async function maybeAlert(scored) {
  const fresh = scored.filter((b) => b.score >= SCORE_ALERT && b.slug && !state.seenAlertSlugs.has(b.slug));
  for (const b of fresh) state.seenAlertSlugs.add(b.slug);
  if (!fresh.length) return;
  const payload = { type: 'makefun_bounty_alert', at: new Date().toISOString(), bounties: fresh };
  if (!WEBHOOK_URL) {
    console.log('[alert] high-score bounties (no WEBHOOK_URL configured):', fresh.map((b) => `${b.title} $${b.prizeUsd} score=${b.score}`).join('; '));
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
function statusPage() {
  const rows = state.bounties.slice(0, 30).map((b, i) => `<tr>
    <td>${i + 1}</td>
    <td><a href="${esc(b.url)}" target="_blank" rel="noopener">${esc(b.title)}</a>${b.entryFeeUsd ? ' <span class="fee">付费报名</span>' : ''}</td>
    <td>$${b.prizeUsd ?? '—'}</td><td>${b.paidPlaces ?? '—'}</td><td>${b.entrants ?? '—'}</td>
    <td>${b.winChance == null ? '—' : (b.winChance * 100).toFixed(1) + '%'}</td>
    <td>${b.evUsd == null ? '—' : '$' + b.evUsd}</td>
    <td>${b.hoursLeft == null ? '—' : b.hoursLeft + 'h'}</td>
    <td><b>${b.score}</b></td></tr>`).join('\n');
  const warn = state.lastError
    ? `<p class="warn">⚠️ 最近一次抓取失败：${esc(state.lastError)}。下方为上次成功数据${state.lastOkAt ? `（${fmtTime(state.lastOkAt)}）` : '（暂无）'}。</p>` : '';
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>make.fun 赏金监控</title>
<style>body{font-family:system-ui,sans-serif;margin:24px;max-width:1000px}table{border-collapse:collapse;width:100%}th,td{border-bottom:1px solid #ddd;padding:6px 8px;text-align:left;font-size:14px}.warn{background:#fff3cd;padding:10px;border-radius:6px}.fee{color:#b00;font-size:12px}small{color:#666}</style>
</head><body>
<h1>make.fun 赏金监控</h1>
<p><small>数据来源：make.fun 公开 API（无需登录）· 每 ${POLL_MINUTES} 分钟轮询一次 · 上次成功更新：${fmtTime(state.lastOkAt)}（北京时间）· 共 ${state.bounties.length} 个开放任务</small></p>
${warn}
<table><thead><tr><th>#</th><th>任务</th><th>奖金池</th><th>获奖名额</th><th>参与人数</th><th>获奖概率*</th><th>期望收益*</th><th>剩余时间</th><th>评分</th></tr></thead>
<tbody>${rows || '<tr><td colspan="9">暂无数据，等待首次轮询…</td></tr>'}</tbody></table>
<p><small>* 粗略估算：假设所有参与者实力相同，期望收益 ≈ 奖金池 ÷ max(参与人数, 获奖名额)，再按剩余时间加权。实际胜率取决于作品质量。进前列名次才有奖金，不保证赚钱。</small></p>
</body></html>`;
}
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({
      ok: true, startedAt: state.startedAt, lastPollAt: state.lastPollAt,
      lastOkAt: state.lastOkAt, lastError: state.lastError,
      bountyCount: state.bounties.length, pollMinutes: POLL_MINUTES,
    }));
  }
  if (url.pathname === '/api/bounties') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ updatedAt: state.lastOkAt, source: state.source, bounties: state.bounties }));
  }
  if (url.pathname === '/') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    return res.end(statusPage());
  }
  res.writeHead(404, { 'content-type': 'text/plain' });
  res.end('not found');
});

if (require.main === module) {
  server.listen(PORT, () => console.log(`bounty-monitor listening on :${PORT}, polling every ${POLL_MINUTES} min`));
  poll();
  setInterval(poll, POLL_MINUTES * 60 * 1000).unref?.();
}
module.exports = { normalise, score, state, server, poll };
