/**
 * SOVRA Frontend Application
 * Full interactive Prediction Market: Dual SOV Points + Multi-chain USDT,
 * LMSR live quoting, SVG probability charts, Portfolio, Leaderboard, and Oracle Console.
 */

import { I18N } from './i18n.js';
import { Web3Usdt } from './web3-usdt.js';

const state = {
  lang: localStorage.getItem('sovra_lang') || 'en',
  currency: localStorage.getItem('sovra_currency') || 'SOV', // SOV | USDT
  category: 'All',
  sort: 'volume',
  search: '',
  config: null,
  user: null,
  markets: [],
  activeMarket: null,
  orderType: 'MARKET', // MARKET | LIMIT
  tradeSide: 'YES',
  tradeAmount: '200',
  limitCents: 30,
  lastQuote: null,
  detailTab: 'positions',
  walletTab: 'sov',
  selectedNetwork: 'amoy',
  web3Account: null,
  web3UsdtBalance: null,
  adminKey: sessionStorage.getItem('sovra_admin_key') || '',
  adminTab: 'create',
  eventSource: null,
  prevProbs: {},
  lastOracleReport: null
};

const $ = (sel, root = document) => root.querySelector(sel);
const t = (key) => (I18N[state.lang] && I18N[state.lang][key]) || I18N.en[key] || key;

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtNum(n, dec = 2) {
  const v = Number(n || 0);
  return v.toLocaleString('en-US', { minimumFractionDigits: dec, maximumFractionDigits: dec });
}

function fmtCompact(n) {
  const v = Number(n || 0);
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}K`;
  return v.toFixed(0);
}

function fmtCurrency(n, cur = state.currency) {
  return cur === 'USDT' ? `$${fmtNum(n, 2)} USDT` : `${fmtNum(n, 0)} SOV`;
}

function fmtCents(prob) {
  return `${Math.round(Number(prob || 0) * 100)}¢`;
}

function fmtMult(prob) {
  const p = Number(prob || 0);
  if (!(p > 0.005)) return '--';
  return `${(1 / p).toFixed(2)}x`;
}

function defaultLimitCents(pool, side) {
  const curCents = Math.round((side === 'YES' ? pool.yesProb : pool.noProb) * 100);
  return Math.max(2, Math.min(98, curCents - 5));
}

function fmtDate(ts) {
  return new Date(ts).toLocaleDateString(state.lang === 'vi' ? 'vi-VN' : 'en-US', {
    month: 'short', day: 'numeric', year: 'numeric'
  });
}

function formatCountdown(closesAt, now = Date.now()) {
  const diff = Number(closesAt) - now;
  if (diff <= 0) {
    return { expired: true, urgent: false, text: t('awaitingOracle') };
  }
  const sec = Math.floor(diff / 1000);
  const days = Math.floor(sec / 86400);
  const hrs = Math.floor((sec % 86400) / 3600);
  const mins = Math.floor((sec % 3600) / 60);
  const remSec = sec % 60;
  const pad = (n) => String(n).padStart(2, '0');
  if (days >= 1) {
    return { expired: false, urgent: false, text: `⏱ ${days}d ${pad(hrs)}h ${pad(mins)}m` };
  }
  if (hrs >= 1) {
    return { expired: false, urgent: hrs < 3, text: `⏱ ${pad(hrs)}:${pad(mins)}:${pad(remSec)}` };
  }
  return { expired: false, urgent: true, text: `⏱ ${pad(mins)}:${pad(remSec)}` };
}

function isMarketTradingClosed(m) {
  return !m || m.status !== 'OPEN' || Number(m.closesAt) <= Date.now();
}

function renderCountdownChip(m) {
  if (m.status !== 'OPEN') {
    return `<span class="status-badge ${m.outcome === 'YES' ? 'yes' : m.outcome === 'NO' ? 'no' : 'void'}">${esc(t('resolved'))}: ${esc(m.outcome)}</span>`;
  }
  const cd = formatCountdown(m.closesAt);
  const cls = cd.expired ? 'expired' : (cd.urgent ? 'urgent' : '');
  return `<span class="countdown-chip ${cls}" data-countdown="${esc(m.closesAt)}" data-mid="${esc(m.id)}">${esc(cd.text)}</span>`;
}

function renderAutoOracleBadge(m) {
  if (!m.autoResolve) return '';
  const r = m.autoResolve;
  const op = r.comparator === 'LTE' ? '≤' : '≥';
  const tip = `Auto-Oracle (${r.provider}): ${r.symbol} ${op} $${Number(r.targetPrice).toLocaleString('en-US')} (${r.mode === 'AT_CLOSE' ? 'At Close' : 'Any Touch'})`;
  return `<span class="auto-oracle-badge" title="${esc(tip)}">⚡ ${esc(r.symbol)} ${op} $${fmtCompact(r.targetPrice)}</span>`;
}

function flashElement(el, dir) {
  if (!el || !dir) return;
  el.classList.remove('flash-up', 'flash-down');
  void el.offsetWidth;
  el.classList.add(dir === 'up' ? 'flash-up' : 'flash-down');
}

function applyStats(stats) {
  if (!stats) return;
  $('#statOpen').textContent = stats.openMarkets;
  $('#statSovVol').textContent = `${fmtCompact(stats.totalVolumeSov)} SOV`;
  $('#statUsdtVol').textContent = `$${fmtCompact(stats.totalVolumeUsdt)}`;
  $('#statTraders').textContent = stats.totalUsers;
}

function recordProbs(markets) {
  for (const m of markets || []) {
    if (!m?.pools) continue;
    state.prevProbs[m.id] = {
      SOV: m.pools.SOV?.yesProb ?? 0.5,
      USDT: m.pools.USDT?.yesProb ?? 0.5
    };
  }
}

function marketTitle(m) {
  return state.lang === 'vi' && m.titleVi ? m.titleVi : m.title;
}

function marketDesc(m) {
  return state.lang === 'vi' && m.descriptionVi ? m.descriptionVi : m.description;
}

function toast(msg, kind = 'info') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = msg;
  $('#toastContainer').appendChild(el);
  setTimeout(() => el.remove(), 4200);
}

async function api(url, opts = {}) {
  const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
  const res = await fetch(url, { ...opts, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

/* --- Initialization --- */
async function init() {
  applyStaticI18n();
  bindGlobalEvents();
  try {
    state.config = await api('/api/config');
    state.selectedNetwork = state.config.defaultNetwork || 'amoy';

    const savedId = localStorage.getItem('sovra_user_id');
    const sess = await api('/api/auth/session', {
      method: 'POST',
      body: JSON.stringify({ userId: savedId || undefined })
    });
    state.user = sess.user;
    localStorage.setItem('sovra_user_id', state.user.id);
    if (state.user.walletAddress) {
      state.web3Account = state.user.walletAddress;
    }

    renderTopbarState();
    renderCategories();
    await loadMarkets();
    connectEvents();
    startCountdownTicker();
  } catch (err) {
    toast(err.message, 'err');
  }
}

/* --- Real-time SSE Multi-Screen Sync & Live Countdown --- */
function setLiveStatus(connected) {
  const pill = $('#liveStatusPill');
  const txt = $('#liveStatusText');
  if (!pill || !txt) return;
  pill.classList.toggle('connecting', !connected);
  txt.textContent = connected ? 'LIVE' : 'SYNC…';
}

function connectEvents() {
  if (typeof EventSource === 'undefined' || !state.user?.id) return;
  if (state.eventSource) {
    state.eventSource.close();
  }
  const es = new EventSource(`/api/events?userId=${encodeURIComponent(state.user.id)}`);
  state.eventSource = es;

  es.addEventListener('connected', () => setLiveStatus(true));
  es.onopen = () => setLiveStatus(true);
  es.onerror = () => setLiveStatus(false);

  es.addEventListener('market:update', async (ev) => {
    try {
      const payload = JSON.parse(ev.data);
      const updated = payload.market;
      if (!updated) return;

      const prev = state.prevProbs[updated.id]?.[state.currency];
      const next = updated.pools?.[state.currency]?.yesProb;
      let dir = null;
      if (typeof prev === 'number' && typeof next === 'number' && Math.abs(next - prev) > 1e-6) {
        dir = next > prev ? 'up' : 'down';
      }
      state.prevProbs[updated.id] = {
        SOV: updated.pools.SOV.yesProb,
        USDT: updated.pools.USDT.yesProb
      };

      // Update local markets array
      const idx = state.markets.findIndex((m) => m.id === updated.id);
      if (idx >= 0) {
        state.markets[idx] = updated;
      }
      applyStats(payload.stats);

      // Update visible cards & flash changed odds
      renderFeatured();
      renderMarketGrid();
      if (dir) {
        const cardEl = document.querySelector(`.market-card[data-mid="${CSS.escape(updated.id)}"]`);
        if (cardEl) flashElement(cardEl.querySelector('.gauge-wrap') || cardEl, dir);
        const featured = state.markets.find((m) => m.featured) || state.markets[0];
        if (featured && featured.id === updated.id) {
          flashElement($('#featuredCard .featured-pct'), dir);
        }
      }

      // If this market modal is open, patch live numbers WITHOUT resetting user's typed stake/limit
      if (state.activeMarket && state.activeMarket.id === updated.id) {
        await syncActiveMarketLive(updated.id, dir);
      }
    } catch {
      // Ignore malformed SSE payload
    }
  });

  es.addEventListener('limit:filled', async (ev) => {
    try {
      const info = JSON.parse(ev.data);
      const sess = await api('/api/auth/session', { method: 'POST', body: JSON.stringify({ userId: state.user.id }) });
      state.user = sess.user;
      renderTopbarState();
      if (state.activeMarket && state.activeMarket.id === info.marketId) {
        await syncActiveMarketLive(info.marketId, null);
      }
      toast(
        `⚡ Limit Filled: ${info.side} @ ${fmtCents(info.limitPrice)} → ${t('toWin')} ${fmtCurrency(info.expectedPayout, info.currency)}`,
        'ok'
      );
    } catch {
      // ignore
    }
  });

  es.addEventListener('market:resolved', async (ev) => {
    try {
      const payload = JSON.parse(ev.data);
      if (payload.market) {
        const idx = state.markets.findIndex((m) => m.id === payload.marketId);
        if (idx >= 0) state.markets[idx] = payload.market;
      }
      applyStats(payload.stats);
      renderFeatured();
      renderMarketGrid();

      const myWin = (payload.affectedUsers || []).find((u) => u.userId === state.user?.id);
      const myRefund = (payload.expiredLimitOrders || []).find((u) => u.userId === state.user?.id);
      if (myWin || myRefund) {
        const sess = await api('/api/auth/session', { method: 'POST', body: JSON.stringify({ userId: state.user.id }) });
        state.user = sess.user;
        renderTopbarState();
        if (myWin && myWin.payout > 0) {
          toast(`🏆 Market Resolved ${payload.outcome}! Auto-paid +${fmtCurrency(myWin.payout, myWin.currency)}`, 'ok');
        } else if (myRefund) {
          toast(`Market Resolved ${payload.outcome}. Unfilled limit order refunded (+${fmtCurrency(myRefund.amount, myRefund.currency)}).`, 'info');
        } else {
          toast(`Market Resolved ${payload.outcome}.${payload.autoResolved ? ' (Auto-Oracle)' : ''}`, 'info');
        }
      } else if (payload.autoResolved) {
        toast(`⚡ Auto-Oracle resolved market → ${payload.outcome}${payload.reason ? ` (${payload.reason})` : ''}`, 'ok');
      }

      if (state.activeMarket && state.activeMarket.id === payload.marketId) {
        const data = await api(`/api/markets/${encodeURIComponent(payload.marketId)}?userId=${encodeURIComponent(state.user?.id || '')}`);
        state.activeMarket = data.market;
        renderMarketModal();
      }
    } catch {
      // ignore
    }
  });

  es.addEventListener('market:closed', (ev) => {
    try {
      const payload = JSON.parse(ev.data);
      if (payload.market) {
        const idx = state.markets.findIndex((m) => m.id === payload.marketId);
        if (idx >= 0) state.markets[idx] = payload.market;
      }
      renderFeatured();
      renderMarketGrid();
      if (state.activeMarket && state.activeMarket.id === payload.marketId) {
        state.activeMarket.isTradingClosed = true;
        renderMarketModal();
      }
    } catch {
      // ignore
    }
  });

  es.addEventListener('market:created', async () => {
    await loadMarkets();
    toast('✦ New prediction market launched!', 'info');
  });

  es.addEventListener('comment:new', (ev) => {
    try {
      const payload = JSON.parse(ev.data);
      if (state.activeMarket && state.activeMarket.id === payload.marketId && payload.comment) {
        const exists = state.activeMarket.comments.some((c) => c.id === payload.comment.id);
        if (!exists) {
          state.activeMarket.comments.unshift(payload.comment);
          const tabBtn = document.querySelector('#detailTabs button[data-tab="discuss"]');
          if (tabBtn) tabBtn.textContent = `${t('tabDiscuss')} (${state.activeMarket.comments.length})`;
          if (state.detailTab === 'discuss') {
            const activeEl = document.activeElement;
            if (!activeEl || activeEl.id !== 'commentInput') {
              renderDetailTabContent();
            }
          }
        }
      }
    } catch {
      // ignore
    }
  });

  es.addEventListener('transfer:reviewed', async (ev) => {
    try {
      const payload = JSON.parse(ev.data);
      if (payload.user && payload.user.id === state.user?.id) {
        state.user = payload.user;
        renderTopbarState();
        toast(`USDT ${payload.transfer.direction} ${payload.transfer.status}!`, payload.transfer.status === 'CONFIRMED' ? 'ok' : 'err');
      }
    } catch {
      // ignore
    }
  });
}

async function syncActiveMarketLive(marketId, dir) {
  try {
    const data = await api(`/api/markets/${encodeURIComponent(marketId)}?userId=${encodeURIComponent(state.user?.id || '')}`);
    if (!state.activeMarket || state.activeMarket.id !== marketId) return;
    state.activeMarket = data.market;

    const body = $('#marketModalBody');
    if (!body) return;
    const cur = state.currency;
    const pool = data.market.pools[cur];
    const hist = (data.market.history && data.market.history[cur]) || [];

    // Patch live price header + flash animation without touching trade inputs
    const bigProbEl = $('#modalBigProb', body);
    const noProbEl = $('#modalNoProb', body);
    const volEl = $('#modalVol', body);
    const chartWrap = $('#modalChartWrap', body);
    const pickYes = $('#pickYes', body);
    const pickNo = $('#pickNo', body);

    if (bigProbEl) {
      bigProbEl.textContent = `${Math.round(pool.yesProb * 100)}% YES`;
      flashElement(bigProbEl, dir);
    }
    if (noProbEl) noProbEl.textContent = `NO ${Math.round(pool.noProb * 100)}%`;
    if (volEl) volEl.textContent = `${t('vol')}: ${cur === 'USDT' ? '$' + fmtNum(pool.volume, 2) : fmtNum(pool.volume, 0) + ' SOV'}`;
    if (chartWrap) chartWrap.innerHTML = buildInteractiveChart(hist);
    if (pickYes) {
      pickYes.innerHTML = `<span class="ob-main">YES <span class="mono">${fmtCents(pool.yesProb)}</span></span><span class="ob-mult">${fmtMult(pool.yesProb)}</span>`;
      if (dir === 'up') flashElement(pickYes, 'up');
    }
    if (pickNo) {
      pickNo.innerHTML = `<span class="ob-main">NO <span class="mono">${fmtCents(pool.noProb)}</span></span><span class="ob-mult">${fmtMult(pool.noProb)}</span>`;
      if (dir === 'down') flashElement(pickNo, 'up');
    }

    const totalUserOrders = (data.market.userPositions?.length || 0) + (data.market.userLimitOrders?.length || 0);
    const posTabBtn = body.querySelector('#detailTabs button[data-tab="positions"]');
    if (posTabBtn) posTabBtn.textContent = `${t('tabPositions')}${totalUserOrders ? ` (${totalUserOrders})` : ''}`;

    // Refresh positions / trades tab live (skip if user is typing in comment box)
    if (state.detailTab === 'positions' || state.detailTab === 'trades') {
      renderDetailTabContent();
    }
    refreshQuote();
  } catch {
    // ignore transient fetch errors
  }
}

function startCountdownTicker() {
  setInterval(() => {
    const now = Date.now();
    let activeJustExpired = false;
    document.querySelectorAll('[data-countdown]').forEach((el) => {
      const closesAt = Number(el.dataset.countdown);
      const cd = formatCountdown(closesAt, now);
      if (el.textContent !== cd.text) el.textContent = cd.text;
      el.classList.toggle('urgent', cd.urgent);
      el.classList.toggle('expired', cd.expired);
      if (cd.expired && state.activeMarket && el.dataset.mid === state.activeMarket.id && !state.activeMarket.isTradingClosed) {
        state.activeMarket.isTradingClosed = true;
        activeJustExpired = true;
      }
    });
    if (activeJustExpired) {
      renderMarketModal();
      renderFeatured();
      renderMarketGrid();
    }
  }, 1000);
}

function applyStaticI18n() {
  document.documentElement.lang = state.lang;
  $('#btnLang').textContent = state.lang.toUpperCase();
  document.querySelectorAll('[data-i18n]').forEach((el) => {
    el.textContent = t(el.dataset.i18n);
  });
  document.querySelectorAll('[data-i18n-placeholder]').forEach((el) => {
    el.placeholder = t(el.dataset.i18nPlaceholder);
  });
}

function bindGlobalEvents() {
  $('#btnModeSov').addEventListener('click', () => setCurrency('SOV'));
  $('#btnModeUsdt').addEventListener('click', () => setCurrency('USDT'));

  $('#btnLang').addEventListener('click', () => {
    state.lang = state.lang === 'en' ? 'vi' : 'en';
    localStorage.setItem('sovra_lang', state.lang);
    applyStaticI18n();
    renderCategories();
    renderFeatured();
    renderMarketGrid();
    if (state.activeMarket) renderMarketModal();
  });

  let searchTimer = null;
  $('#searchInput').addEventListener('input', (e) => {
    state.search = e.target.value;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(loadMarkets, 180);
  });

  $('#sortSelect').addEventListener('change', (e) => {
    state.sort = e.target.value;
    loadMarkets();
  });

  $('#btnBalancePill').addEventListener('click', () => openWalletModal(state.currency === 'USDT' ? 'web3' : 'sov'));
  $('#btnWallet').addEventListener('click', () => openWalletModal(state.currency === 'USDT' ? 'web3' : 'sov'));
  $('#btnPortfolio').addEventListener('click', openPortfolioModal);
  $('#btnLeaderboard').addEventListener('click', openLeaderboardModal);
  $('#btnOracle').addEventListener('click', openOracleModal);

  // Close modals on backdrop click or Escape
  ['marketModal', 'walletModal', 'portfolioModal', 'leaderboardModal', 'oracleModal'].forEach((id) => {
    const bd = $(`#${id}`);
    bd.addEventListener('click', (e) => {
      if (e.target === bd) closeModal(id);
    });
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      ['marketModal', 'walletModal', 'portfolioModal', 'leaderboardModal', 'oracleModal'].forEach(closeModal);
    }
  });
}

function closeModal(id) {
  $(`#${id}`).classList.remove('open');
  if (id === 'marketModal') state.activeMarket = null;
}

function setCurrency(cur) {
  state.currency = cur;
  localStorage.setItem('sovra_currency', cur);
  renderTopbarState();
  renderFeatured();
  renderMarketGrid();
  if (state.activeMarket) {
    renderMarketModal();
  }
}

function renderTopbarState() {
  const isSov = state.currency === 'SOV';
  $('#btnModeSov').className = isSov ? 'active-sov' : '';
  $('#btnModeUsdt').className = !isSov ? 'active-usdt' : '';
  $('#balDot').className = isSov ? 'dot-sov' : 'dot-usdt';
  if (state.user) {
    $('#balAmount').textContent = isSov
      ? `${fmtNum(state.user.sovBalance, 0)} SOV`
      : `$${fmtNum(state.user.usdtBalance, 2)} USDT`;
    $('#btnWallet').textContent = state.user.walletAddress
      ? `${state.user.walletAddress.slice(0, 6)}…${state.user.walletAddress.slice(-4)}`
      : t('walletBtn');
  }
}

function renderCategories() {
  const cats = [
    { key: 'All', label: t('catAll') },
    { key: 'Crypto', label: t('catCrypto') },
    { key: 'Macro', label: t('catMacro') },
    { key: 'AI & Tech', label: t('catAi') },
    { key: 'Geopolitics', label: t('catGeo') },
    { key: 'Sports', label: t('catSports') }
  ];
  $('#categoryPills').innerHTML = cats.map((c) => `
    <button type="button" class="cat-pill ${state.category === c.key ? 'active' : ''}" data-cat="${esc(c.key)}">
      ${esc(c.label)}
    </button>
  `).join('');
  $('#categoryPills').querySelectorAll('button').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.category = btn.dataset.cat;
      renderCategories();
      loadMarkets();
    });
  });
}

async function loadMarkets() {
  const params = new URLSearchParams();
  if (state.category !== 'All') params.set('category', state.category);
  if (state.search.trim()) params.set('q', state.search.trim());
  params.set('sort', state.sort);

  const data = await api(`/api/markets?${params.toString()}`);
  state.markets = data.markets || [];
  recordProbs(state.markets);
  applyStats(data.stats);
  renderFeatured();
  renderMarketGrid();
}

function renderSparklineSvg(points, width = 160, height = 46) {
  if (!points || points.length < 2) return '';
  const step = width / (points.length - 1);
  const coords = points.map((p, i) => {
    const x = (i * step).toFixed(1);
    const y = (height - 4 - Math.min(1, Math.max(0, p)) * (height - 8)).toFixed(1);
    return `${x},${y}`;
  });
  const lastY = coords[coords.length - 1].split(',')[1];
  return `
    <svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" aria-hidden="true">
      <polyline fill="none" stroke="#D4AF37" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" points="${coords.join(' ')}" />
      <circle cx="${width}" cy="${lastY}" r="3" fill="#F4D57A" />
    </svg>
  `;
}

function renderFeatured() {
  const container = $('#featuredCard');
  const featured = state.markets.find((m) => m.featured) || state.markets[0];
  if (!featured) {
    container.innerHTML = `<div class="text-muted">No markets available.</div>`;
    return;
  }
  const pool = featured.pools[state.currency];
  const pct = Math.round(pool.yesProb * 100);
  const closed = isMarketTradingClosed(featured);
  container.innerHTML = `
    <div class="featured-top">
      <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
        <span class="featured-tag">◆ ${esc(t('featuredTag'))} · ${esc(featured.category)}</span>
        ${renderAutoOracleBadge(featured)}
      </div>
      ${renderCountdownChip(featured)}
    </div>
    <div class="featured-title">${esc(marketTitle(featured))}</div>
    <div class="featured-prob-row">
      <div class="featured-pct">${pct}% <small>${esc(t('chance'))} (${esc(state.currency)})</small></div>
      <div>${renderSparklineSvg(featured.sparkline, 180, 56)}</div>
    </div>
    <div class="prob-bar"><div class="prob-bar-fill" style="width:${pct}%"></div></div>
    <div class="featured-actions">
      <button type="button" class="btn btn-yes" data-quick="YES" ${closed ? 'disabled' : ''}>
        <span>${esc(t('buyYes'))}</span><strong class="mono">${fmtCents(pool.yesProb)} · ${fmtMult(pool.yesProb)}</strong>
      </button>
      <button type="button" class="btn btn-no" data-quick="NO" ${closed ? 'disabled' : ''}>
        <span>${esc(t('buyNo'))}</span><strong class="mono">${fmtCents(pool.noProb)} · ${fmtMult(pool.noProb)}</strong>
      </button>
    </div>
    <div class="card-foot">
      <span>${esc(t('vol'))}: <strong>${state.currency === 'USDT' ? '$' + fmtCompact(pool.volume) : fmtCompact(pool.volume) + ' SOV'}</strong></span>
      <span><strong>${featured.tradersCount}</strong> ${esc(t('traders'))}</span>
    </div>
  `;
  container.onclick = (e) => {
    const qBtn = e.target.closest('[data-quick]');
    openMarketModal(featured.id, qBtn ? qBtn.dataset.quick : 'YES');
  };
}

function renderGauge(prob) {
  const pct = Math.round(prob * 100);
  const r = 23;
  const c = 2 * Math.PI * r;
  const offset = c * (1 - prob);
  const color = pct >= 50 ? '#10B981' : '#F43F5E';
  return `
    <div class="gauge-wrap">
      <svg width="58" height="58" viewBox="0 0 58 58">
        <circle cx="29" cy="29" r="${r}" fill="none" stroke="rgba(255,255,255,0.08)" stroke-width="4.5" />
        <circle cx="29" cy="29" r="${r}" fill="none" stroke="${color}" stroke-width="4.5"
                stroke-dasharray="${c.toFixed(1)}" stroke-dashoffset="${offset.toFixed(1)}" stroke-linecap="round" />
      </svg>
      <span class="gauge-val" style="color:${color}">${pct}%</span>
    </div>
  `;
}

function renderMarketGrid() {
  const grid = $('#marketGrid');
  if (!state.markets.length) {
    grid.innerHTML = `<div class="text-muted" style="grid-column:1/-1;text-align:center;padding:48px 0;">No markets match your filter.</div>`;
    return;
  }
  grid.innerHTML = state.markets.map((m) => {
    const pool = m.pools[state.currency];
    const pct = Math.round(pool.yesProb * 100);
    const closed = isMarketTradingClosed(m);

    return `
      <article class="market-card" data-mid="${esc(m.id)}">
        <div>
          <div class="card-head" style="margin-bottom:10px;">
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
              <span class="cat-badge">${esc(m.category)}</span>
              ${renderAutoOracleBadge(m)}
            </div>
            ${renderCountdownChip(m)}
          </div>
          <div class="card-title-row">
            <h3 class="card-title">${esc(marketTitle(m))}</h3>
            ${renderGauge(pool.yesProb)}
          </div>
        </div>
        <div>
          <div class="prob-bar" style="margin-bottom:12px;"><div class="prob-bar-fill" style="width:${pct}%"></div></div>
          <div class="card-actions" style="margin-bottom:12px;">
            <button type="button" class="btn btn-yes" data-side="YES" ${closed ? 'disabled' : ''}>
              <span>YES ${fmtCents(pool.yesProb)}</span><strong class="mono">${fmtMult(pool.yesProb)}</strong>
            </button>
            <button type="button" class="btn btn-no" data-side="NO" ${closed ? 'disabled' : ''}>
              <span>NO ${fmtCents(pool.noProb)}</span><strong class="mono">${fmtMult(pool.noProb)}</strong>
            </button>
          </div>
          <div class="card-foot">
            <span>${esc(t('vol'))}: <strong>${state.currency === 'USDT' ? '$' + fmtCompact(pool.volume) : fmtCompact(pool.volume) + ' SOV'}</strong></span>
            <span><strong>${m.tradersCount}</strong> ${esc(t('traders'))}</span>
          </div>
        </div>
      </article>
    `;
  }).join('');

  grid.querySelectorAll('.market-card').forEach((card) => {
    card.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-side]');
      openMarketModal(card.dataset.mid, btn ? btn.dataset.side : 'YES');
    });
  });
}

/* --- Market Detail Modal & Live Market/Limit Quoting --- */
async function openMarketModal(marketId, initialSide = 'YES') {
  try {
    const data = await api(`/api/markets/${encodeURIComponent(marketId)}?userId=${encodeURIComponent(state.user?.id || '')}`);
    state.activeMarket = data.market;
    state.orderType = 'MARKET';
    state.tradeSide = initialSide;
    state.tradeAmount = state.currency === 'USDT' ? '25' : '200';
    state.limitCents = defaultLimitCents(data.market.pools[state.currency], initialSide);
    state.detailTab = 'positions';
    renderMarketModal();
    $('#marketModal').classList.add('open');
  } catch (err) {
    toast(err.message, 'err');
  }
}

function buildInteractiveChart(points) {
  const pts = points && points.length ? points : [{ p: 0.5, ts: Date.now() }];
  const W = 560, H = 200, padL = 38, padR = 12, padT = 14, padB = 24;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const coords = pts.map((pt, idx) => {
    const x = pts.length === 1 ? padL + plotW / 2 : padL + (idx / (pts.length - 1)) * plotW;
    const y = padT + (1 - Math.min(1, Math.max(0, pt.p))) * plotH;
    return { x, y, p: pt.p, ts: pt.ts };
  });
  const lineStr = coords.map((c) => `${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(' ');
  const areaStr = `${coords[0].x.toFixed(1)},${(padT + plotH).toFixed(1)} ${lineStr} ${coords[coords.length - 1].x.toFixed(1)},${(padT + plotH).toFixed(1)}`;
  const last = coords[coords.length - 1];

  return `
    <svg class="chart-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
      <defs>
        <linearGradient id="sovraGrad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#10B981" stop-opacity="0.32" />
          <stop offset="100%" stop-color="#10B981" stop-opacity="0.0" />
        </linearGradient>
      </defs>
      ${[0, 0.25, 0.5, 0.75, 1].map((g) => {
        const y = (padT + (1 - g) * plotH).toFixed(1);
        return `
          <line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="rgba(255,255,255,0.06)" stroke-dasharray="3,4"/>
          <text x="${padL - 6}" y="${Number(y) + 4}" text-anchor="end" fill="#64708A" font-size="10" font-family="JetBrains Mono">${Math.round(g * 100)}%</text>
        `;
      }).join('')}
      <polygon points="${areaStr}" fill="url(#sovraGrad)" />
      <polyline points="${lineStr}" fill="none" stroke="#10B981" stroke-width="2.4" stroke-linejoin="round" stroke-linecap="round" />
      <circle cx="${last.x.toFixed(1)}" cy="${last.y.toFixed(1)}" r="4.5" fill="#34D399" stroke="#080A0F" stroke-width="2" />
    </svg>
  `;
}

function renderMarketModal() {
  const m = state.activeMarket;
  if (!m) return;
  const cur = state.currency;
  const pool = m.pools[cur];
  const hist = (m.history && m.history[cur]) || [];
  const bal = cur === 'SOV' ? state.user.sovBalance : state.user.usdtBalance;
  const isResolved = m.status !== 'OPEN';
  const isExpiredOpen = m.status === 'OPEN' && Number(m.closesAt) <= Date.now();
  const isClosed = isResolved || isExpiredOpen;
  const curSideProb = state.tradeSide === 'YES' ? pool.yesProb : pool.noProb;
  const curSideCents = Math.round(curSideProb * 100);
  const limitCents = Math.max(2, Math.min(98, Math.round(Number(state.limitCents) || defaultLimitCents(pool, state.tradeSide))));
  state.limitCents = limitCents;
  const isLimitInstant = limitCents >= curSideCents;
  const totalUserOrders = (m.userPositions?.length || 0) + (m.userLimitOrders?.length || 0);

  const body = $('#marketModalBody');
  body.innerHTML = `
    <div class="modal-head">
      <div>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:8px;">
          <span class="cat-badge">${esc(m.category)}</span>
          <span class="cat-badge ${cur === 'USDT' ? 'text-usdt' : 'text-gold'}">${esc(cur)} Pool</span>
          ${renderAutoOracleBadge(m)}
          ${m.allowCashOut === false ? `<span class="lock-badge" title="${esc(t('cashOutLockedTip'))}">🔒 ${esc(t('cashOutLocked'))}</span>` : ''}
          ${renderCountdownChip(m)}
        </div>
        <h2 class="modal-title">${esc(marketTitle(m))}</h2>
      </div>
      <button class="modal-close" id="closeMarketModal" type="button" aria-label="Close">✕</button>
    </div>

    <div class="detail-grid">
      <div>
        <div class="chart-card">
          <div class="chart-header">
            <div>
              <span id="modalBigProb" class="chart-big-prob">${Math.round(pool.yesProb * 100)}% YES</span>
              <span id="modalNoProb" class="text-muted" style="margin-left:10px;font-size:13px;">NO ${Math.round(pool.noProb * 100)}%</span>
            </div>
            <div id="modalVol" class="text-muted mono" style="font-size:12px;">
              ${esc(t('vol'))}: ${cur === 'USDT' ? '$' + fmtNum(pool.volume, 2) : fmtNum(pool.volume, 0) + ' SOV'}
            </div>
          </div>
          <div id="modalChartWrap">${buildInteractiveChart(hist)}</div>
        </div>

        <div class="sub-tabs" id="detailTabs">
          <button type="button" class="${state.detailTab === 'positions' ? 'active' : ''}" data-tab="positions">${esc(t('tabPositions'))}${totalUserOrders ? ` (${totalUserOrders})` : ''}</button>
          <button type="button" class="${state.detailTab === 'trades' ? 'active' : ''}" data-tab="trades">${esc(t('tabTrades'))}</button>
          <button type="button" class="${state.detailTab === 'discuss' ? 'active' : ''}" data-tab="discuss">${esc(t('tabDiscuss'))} (${m.comments.length})</button>
          <button type="button" class="${state.detailTab === 'rules' ? 'active' : ''}" data-tab="rules">${esc(t('tabRules'))}</button>
        </div>
        <div id="detailTabContent"></div>
      </div>

      <div class="trade-box">
        <div>
          <div class="seg-tabs">
            <button type="button" id="tabMarket" class="${state.orderType === 'MARKET' ? 'active' : ''}">${esc(t('orderMarket'))}</button>
            <button type="button" id="tabLimit" class="${state.orderType === 'LIMIT' ? 'active' : ''}">${esc(t('orderLimit'))}</button>
          </div>
          <div class="text-muted" style="font-size:11.5px;margin-top:6px;text-align:center;">
            ${esc(state.orderType === 'MARKET' ? t('orderMarketHint') : t('orderLimitHint'))}
          </div>
        </div>

        <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
          <button type="button" id="pickYes" class="btn btn-yes outcome-btn ${state.tradeSide === 'YES' ? 'active' : ''}">
            <span class="ob-main">YES <span class="mono">${fmtCents(pool.yesProb)}</span></span>
            <span class="ob-mult">${fmtMult(pool.yesProb)}</span>
          </button>
          <button type="button" id="pickNo" class="btn btn-no outcome-btn ${state.tradeSide === 'NO' ? 'active' : ''}">
            <span class="ob-main">NO <span class="mono">${fmtCents(pool.noProb)}</span></span>
            <span class="ob-mult">${fmtMult(pool.noProb)}</span>
          </button>
        </div>

        ${state.orderType === 'LIMIT' ? `
          <div class="field">
            <label>
              <span>${esc(t('targetPrice'))} (${esc(state.tradeSide)})</span>
              <span class="mono text-gold">${limitCents}¢ = ${(100 / limitCents).toFixed(2)}x</span>
            </label>
            <div class="limit-price-wrap">
              <button type="button" class="limit-step-btn" data-lstep="-5">-5¢</button>
              <button type="button" class="limit-step-btn" data-lstep="-1">-1¢</button>
              <input id="limitCentsInput" type="number" min="2" max="98" step="1" value="${limitCents}" ${isClosed ? 'disabled' : ''} />
              <button type="button" class="limit-step-btn" data-lstep="1">+1¢</button>
              <button type="button" class="limit-step-btn" data-lstep="5">+5¢</button>
            </div>
            <input id="limitCentsRange" class="limit-range" type="range" min="2" max="98" step="1" value="${limitCents}" ${isClosed ? 'disabled' : ''} />
            <div id="limitNote" class="limit-note ${isLimitInstant ? 'instant' : ''}">
              ${esc(isLimitInstant ? t('limitInstantNote') : t('limitWaitNote'))}
            </div>
          </div>
        ` : ''}

        <div class="field">
          <label>
            <span>${esc(t('stakeAmount'))} (${esc(cur)})</span>
            <span class="mono">${esc(t('available'))}: ${fmtNum(bal, cur === 'USDT' ? 2 : 0)} ${esc(cur)}</span>
          </label>
          <input id="tradeInput" type="number" min="1" step="any" value="${esc(state.tradeAmount)}" ${isClosed ? 'disabled' : ''} />
          <div class="presets" id="tradePresets">
            ${cur === 'USDT'
              ? `<button type="button" data-val="10">$10</button><button type="button" data-val="50">$50</button><button type="button" data-val="100">$100</button><button type="button" data-val="MAX">Max</button>`
              : `<button type="button" data-val="100">100</button><button type="button" data-val="500">500</button><button type="button" data-val="1000">1K</button><button type="button" data-val="MAX">Max</button>`}
          </div>
        </div>

        <div id="liveQuoteBox">
          <div class="quote-box"><div class="text-muted">Calculating...</div></div>
        </div>

        ${isExpiredOpen ? `<div class="closed-banner">⏱ ${esc(t('tradingClosedBanner'))}</div>` : ''}

        <button id="btnExecuteTrade" type="button" class="btn ${cur === 'USDT' ? 'btn-usdt' : 'btn-gold'}" style="width:100%;padding:12px;" ${isClosed ? 'disabled' : ''}>
          ${isResolved
            ? `${esc(t('resolved'))}: ${esc(m.outcome)}`
            : isExpiredOpen
              ? esc(t('awaitingOracle'))
              : (state.orderType === 'MARKET' ? `${esc(t('betNow'))} · ${esc(state.tradeSide)}` : `${esc(t('placeLimit'))} · ${esc(state.tradeSide)} @ ${limitCents}¢`)}
        </button>

        ${cur === 'USDT' && bal < 1 ? `
          <div class="info-banner">
            ${esc(t('needUsdtHint'))}
            <div style="margin-top:8px;">
              <button type="button" id="openUsdtFromTrade" class="btn btn-usdt" style="padding:6px 12px;font-size:12px;">+ Deposit USDT</button>
            </div>
          </div>
        ` : ''}
      </div>
    </div>
  `;

  $('#closeMarketModal', body).onclick = () => closeModal('marketModal');
  $('#tabMarket', body).onclick = () => { state.orderType = 'MARKET'; renderMarketModal(); };
  $('#tabLimit', body).onclick = () => {
    state.orderType = 'LIMIT';
    state.limitCents = defaultLimitCents(pool, state.tradeSide);
    renderMarketModal();
  };
  $('#pickYes', body).onclick = () => {
    state.tradeSide = 'YES';
    state.limitCents = defaultLimitCents(pool, 'YES');
    renderMarketModal();
  };
  $('#pickNo', body).onclick = () => {
    state.tradeSide = 'NO';
    state.limitCents = defaultLimitCents(pool, 'NO');
    renderMarketModal();
  };

  const openUsdtBtn = $('#openUsdtFromTrade', body);
  if (openUsdtBtn) openUsdtBtn.onclick = () => openWalletModal('web3');

  const input = $('#tradeInput', body);
  input.addEventListener('input', () => {
    state.tradeAmount = input.value;
    refreshQuote();
  });

  if (state.orderType === 'LIMIT') {
    const syncLimit = (nextCents) => {
      const clamped = Math.max(2, Math.min(98, Math.round(Number(nextCents) || 2)));
      state.limitCents = clamped;
      const numEl = $('#limitCentsInput', body);
      const rngEl = $('#limitCentsRange', body);
      if (numEl && Number(numEl.value) !== clamped) numEl.value = clamped;
      if (rngEl && Number(rngEl.value) !== clamped) rngEl.value = clamped;
      const lbl = body.querySelector('.field label .text-gold');
      if (lbl) lbl.textContent = `${clamped}¢ = ${(100 / clamped).toFixed(2)}x`;
      const noteEl = $('#limitNote', body);
      const instant = clamped >= curSideCents;
      if (noteEl) {
        noteEl.className = `limit-note ${instant ? 'instant' : ''}`;
        noteEl.textContent = instant ? t('limitInstantNote') : t('limitWaitNote');
      }
      refreshQuote();
    };
    $('#limitCentsInput', body).addEventListener('input', (e) => {
      const v = Number(e.target.value);
      if (v >= 2 && v <= 98) syncLimit(v);
    });
    $('#limitCentsRange', body).addEventListener('input', (e) => syncLimit(e.target.value));
    body.querySelectorAll('[data-lstep]').forEach((btn) => {
      btn.addEventListener('click', () => syncLimit(state.limitCents + Number(btn.dataset.lstep)));
    });
  }

  $('#tradePresets', body).querySelectorAll('button').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (btn.dataset.val === 'MAX') {
        input.value = Math.floor(bal * 100) / 100;
      } else if (btn.dataset.val) {
        input.value = btn.dataset.val;
      }
      state.tradeAmount = input.value;
      refreshQuote();
    });
  });

  $('#btnExecuteTrade', body).onclick = executeTrade;

  $('#detailTabs', body).querySelectorAll('button').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.detailTab = btn.dataset.tab;
      renderMarketModal();
    });
  });

  renderDetailTabContent();
  refreshQuote();
}

function renderDetailTabContent() {
  const m = state.activeMarket;
  const el = $('#detailTabContent');
  if (!m || !el) return;

  if (state.detailTab === 'positions') {
    const pos = m.userPositions || [];
    const limits = m.userLimitOrders || [];
    if (!pos.length && !limits.length) {
      el.innerHTML = `<div class="text-muted" style="padding:18px 0;">${esc(t('noPositions'))}</div>`;
      return;
    }
    const posHtml = pos.length ? `
      <table class="table" style="margin-bottom:${limits.length ? '18px' : '0'};">
        <thead>
          <tr>
            <th>Pool</th>
            <th>Side</th>
            <th>${esc(t('staked'))}</th>
            <th>${esc(t('toWin'))}</th>
            <th>${esc(t('cashOutNow'))}<span class="help-tip" title="${esc(t('cashOutTip'))}">?</span></th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          ${pos.map((p) => {
            const pnl = Number(p.cashOutPnl || 0);
            const pnlSign = pnl >= 0 ? '+' : '';
            const canCashOut = !isMarketTradingClosed(m) && m.allowCashOut !== false;
            return `
              <tr>
                <td><span class="${p.currency === 'USDT' ? 'text-usdt' : 'text-gold'} mono">${esc(p.currency)}</span></td>
                <td><strong class="${p.side === 'YES' ? 'text-yes' : 'text-no'}">${esc(p.side)}</strong> <span class="text-muted mono" style="font-size:11px;">@${fmtCents(p.avgEntry)}</span></td>
                <td class="mono">${fmtCurrency(p.cost_basis, p.currency)}</td>
                <td class="mono text-yes"><strong>${fmtCurrency(p.potentialPayout, p.currency)}</strong> <span class="text-muted" style="font-size:11px;">(${Number(p.multiplier || 0).toFixed(2)}x)</span></td>
                <td class="mono">
                  ${fmtCurrency(p.cashOutValue, p.currency)}
                  <span class="${pnl >= 0 ? 'text-yes' : 'text-no'}" style="font-size:11px;display:block;">${pnlSign}${fmtCurrency(pnl, p.currency)}</span>
                </td>
                <td style="text-align:right;">
                  ${m.status !== 'OPEN'
                    ? `<span class="text-muted" style="font-size:11px;">Settled</span>`
                    : canCashOut
                      ? `<button type="button" class="btn btn-ghost btn-xs" title="${esc(t('cashOutTip'))}" data-cashout-cur="${esc(p.currency)}" data-cashout-side="${esc(p.side)}">${esc(t('cashOut'))}</button>`
                      : `<span class="lock-badge" title="${esc(m.allowCashOut === false ? t('cashOutLockedTip') : t('tradingClosedBanner'))}">🔒 ${esc(m.allowCashOut === false ? t('cashOutLocked') : t('awaitingOracle'))}</span>`}
                </td>
              </tr>
            `;
          }).join('')}
        </tbody>
      </table>
    ` : '';

    const limitsHtml = limits.length ? `
      <div style="font-size:12px;font-weight:700;color:var(--gold-bright);margin-bottom:8px;text-transform:uppercase;letter-spacing:0.06em;">
        ⏳ ${esc(t('openLimitOrders'))} (${limits.length})
      </div>
      <table class="table">
        <thead>
          <tr>
            <th>Pool</th>
            <th>Side</th>
            <th>${esc(t('target'))}</th>
            <th>${esc(t('staked'))}</th>
            <th>${esc(t('toWin'))}</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          ${limits.map((o) => `
            <tr>
              <td><span class="${o.currency === 'USDT' ? 'text-usdt' : 'text-gold'} mono">${esc(o.currency)}</span></td>
              <td><strong class="${o.side === 'YES' ? 'text-yes' : 'text-no'}">${esc(o.side)}</strong></td>
              <td class="mono text-gold">${fmtCents(o.limit_price)} (${(1 / o.limit_price).toFixed(2)}x)</td>
              <td class="mono">${fmtCurrency(o.amount, o.currency)}</td>
              <td class="mono text-yes">${fmtCurrency(o.expected_payout, o.currency)}</td>
              <td style="text-align:right;">
                <button type="button" class="btn btn-no btn-xs" data-cancel-limit="${esc(o.id)}">${esc(t('cancelOrder'))}</button>
              </td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    ` : '';

    el.innerHTML = posHtml + limitsHtml;

    el.querySelectorAll('[data-cashout-side]').forEach((btn) => {
      btn.onclick = () => cashOutPosition(m.id, btn.dataset.cashoutCur, btn.dataset.cashoutSide);
    });
    el.querySelectorAll('[data-cancel-limit]').forEach((btn) => {
      btn.onclick = () => cancelLimitOrder(btn.dataset.cancelLimit);
    });
  } else if (state.detailTab === 'trades') {
    if (!m.recentTrades.length) {
      el.innerHTML = `<div class="text-muted" style="padding:18px 0;">No trades recorded yet.</div>`;
      return;
    }
    el.innerHTML = `
      <table class="table">
        <thead><tr><th>Trader</th><th>Type</th><th>${esc(t('staked'))}</th><th>${esc(t('toWin'))}</th><th>Price</th></tr></thead>
        <tbody>
          ${m.recentTrades.map((tr) => `
            <tr>
              <td>${esc(tr.handle)}</td>
              <td><strong class="${tr.side === 'YES' ? 'text-yes' : 'text-no'}">${esc(tr.action === 'SELL' ? 'CASH OUT' : tr.action)} ${esc(tr.side)}</strong></td>
              <td class="mono">${fmtCurrency(tr.amount, tr.currency)}</td>
              <td class="mono">${fmtCurrency(tr.shares, tr.currency)}</td>
              <td class="mono">${fmtCents(tr.avg_price)}</td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    `;
  } else if (state.detailTab === 'discuss') {
    el.innerHTML = `
      <form id="commentForm" style="display:flex;gap:8px;margin-bottom:14px;">
        <input id="commentInput" type="text" placeholder="${esc(t('commentPlaceholder'))}" style="flex:1;background:var(--bg-input);border:1px solid var(--border-soft);border-radius:10px;padding:10px 12px;" />
        <button type="submit" class="btn btn-gold">${esc(t('postComment'))}</button>
      </form>
      <div>
        ${m.comments.map((c) => `
          <div class="comment-item">
            <div class="comment-meta">
              <strong>${esc(c.handle)}</strong>
              ${c.side_badge ? `<span class="status-badge ${c.side_badge === 'YES' ? 'yes' : 'no'}">${esc(c.side_badge)}</span>` : ''}
              <span class="text-muted">${new Date(c.created_at).toLocaleString()}</span>
            </div>
            <div style="font-size:13.5px;line-height:1.5;">${esc(c.body)}</div>
          </div>
        `).join('')}
      </div>
    `;
    $('#commentForm', el).addEventListener('submit', async (e) => {
      e.preventDefault();
      const body = $('#commentInput', el).value.trim();
      if (!body) return;
      try {
        await api(`/api/markets/${m.id}/comments`, {
          method: 'POST',
          body: JSON.stringify({ userId: state.user.id, body, sideBadge: state.tradeSide })
        });
        await openMarketModal(m.id, state.tradeSide);
        state.detailTab = 'discuss';
        renderMarketModal();
      } catch (err) {
        toast(err.message, 'err');
      }
    });
  } else {
    el.innerHTML = `
      <div style="display:flex;flex-direction:column;gap:12px;font-size:13.5px;line-height:1.6;">
        <p>${esc(marketDesc(m))}</p>
        <div class="info-banner">
          <strong>Resolution Source:</strong> ${esc(m.resolutionSource)}<br/>
          <strong>Oracle Automation:</strong> ${m.autoResolve
            ? `⚡ Auto-Oracle (${esc(m.autoResolve.provider.toUpperCase())}) — resolves YES if <code>${esc(m.autoResolve.symbol)}</code> ${m.autoResolve.comparator === 'LTE' ? '≤' : '≥'} <strong>$${Number(m.autoResolve.targetPrice).toLocaleString('en-US')}</strong> (${m.autoResolve.mode === 'AT_CLOSE' ? 'evaluated at closing time' : 'triggered on any touch prior to close'}). Auto-pays all winners immediately.`
            : 'Manual Sovereign Oracle verification after closing time. Auto-pays all winners immediately upon resolution.'}<br/>
          <strong>Early Cash Out Policy:</strong> ${m.allowCashOut === false ? `🔒 ${esc(t('cashOutLockedTip'))}` : `✓ ${esc(t('cashOutTip'))}`}<br/>
          <strong>Settlement Model:</strong> Dual independent LMSR AMM Pools (SOV Play Points &amp; USDT Ledger). Winning shares redeem 1.00 unit each; VOID refunds full cost basis.
        </div>
      </div>
    `;
  }
}

async function refreshQuote() {
  const box = $('#liveQuoteBox');
  const btn = $('#btnExecuteTrade');
  const m = state.activeMarket;
  if (!box || !m) return;
  const val = Number(state.tradeAmount);
  if (!(val > 0)) {
    state.lastQuote = null;
    box.innerHTML = `<div class="quote-box"><div class="text-muted">Enter stake amount to see payout.</div></div>`;
    return;
  }
  try {
    const payload = state.orderType === 'LIMIT'
      ? { marketId: m.id, currency: state.currency, action: 'BUY', orderType: 'LIMIT', side: state.tradeSide, amount: val, limitPrice: state.limitCents / 100 }
      : { marketId: m.id, currency: state.currency, action: 'BUY', orderType: 'MARKET', side: state.tradeSide, amount: val };
    const { quote } = await api('/api/quote', { method: 'POST', body: JSON.stringify(payload) });
    state.lastQuote = quote;
    const mult = Number(quote.multiplier || 0).toFixed(2);
    const impactWarn = state.orderType === 'MARKET' && Math.abs(quote.priceImpactPct) >= 1.5
      ? `<span>${esc(t('priceImpact'))}: <strong style="color:#FBBF24;">+${quote.priceImpactPct.toFixed(1)}%</strong></span>`
      : '';

    box.innerHTML = `
      <div class="payout-hero">
        <div class="payout-hero-top">
          <span class="payout-hero-label">${esc(t('ifWinReceive'))}</span>
          <span class="payout-hero-val">${fmtCurrency(quote.potentialPayout, state.currency)}</span>
        </div>
        <div class="payout-hero-sub">
          <span>${esc(t('estProfit'))}</span>
          <strong>+${fmtCurrency(quote.potentialProfit, state.currency)} (+${quote.roiPct.toFixed(0)}% · ${mult}x)</strong>
        </div>
        <div class="quote-meta">
          <span>${esc(t('entryPrice'))}: <strong>${fmtCents(quote.avgPrice)}</strong></span>
          <span>${esc(t('protocolFee'))}: <strong>${fmtCurrency(quote.fee, state.currency)}</strong></span>
          ${impactWarn}
        </div>
      </div>
    `;

    if (btn && !isMarketTradingClosed(m)) {
      if (state.orderType === 'MARKET') {
        btn.textContent = `${t('betNow')} ${fmtCurrency(val, state.currency)} · ${state.tradeSide} → ${fmtCurrency(quote.potentialPayout, state.currency)}`;
      } else {
        btn.textContent = `${t('placeLimit')} ${state.tradeSide} @ ${state.limitCents}¢ (${fmtCurrency(val, state.currency)})`;
      }
    }
  } catch (err) {
    box.innerHTML = `<div class="quote-box"><div class="text-no">${esc(err.message)}</div></div>`;
  }
}

async function executeTrade() {
  const m = state.activeMarket;
  if (!m) return;
  const val = Number(state.tradeAmount);
  try {
    if (state.orderType === 'LIMIT') {
      const res = await api('/api/orders/limit', {
        method: 'POST',
        body: JSON.stringify({
          userId: state.user.id,
          marketId: m.id,
          currency: state.currency,
          side: state.tradeSide,
          amount: val,
          limitPrice: state.limitCents / 100
        })
      });
      state.user = res.user;
      state.activeMarket = res.market;
      renderTopbarState();
      renderMarketModal();
      await loadMarkets();
      if (res.filledImmediately) {
        toast(`Filled immediately at market! Win payout: ${fmtCurrency(res.quote.potentialPayout, state.currency)}`, 'ok');
      } else {
        toast(`Limit order placed: ${state.tradeSide} @ ${state.limitCents}¢ (Win: ${fmtCurrency(res.quote.potentialPayout, state.currency)})`, 'ok');
      }
      return;
    }

    const res = await api('/api/trade', {
      method: 'POST',
      body: JSON.stringify({
        userId: state.user.id,
        marketId: m.id,
        currency: state.currency,
        action: 'BUY',
        side: state.tradeSide,
        amount: val
      })
    });
    state.user = res.user;
    state.activeMarket = res.market;
    renderTopbarState();
    renderMarketModal();
    await loadMarkets();
    toast(`Bet placed on ${state.tradeSide}! If right, you win ${fmtCurrency(res.quote.potentialPayout, state.currency)}`, 'ok');
  } catch (err) {
    toast(err.message, 'err');
  }
}

async function cashOutPosition(marketId, currency, side, fromPortfolio = false) {
  try {
    const res = await api('/api/trade', {
      method: 'POST',
      body: JSON.stringify({
        userId: state.user.id,
        marketId,
        currency,
        action: 'SELL',
        side,
        shares: 'ALL'
      })
    });
    state.user = res.user;
    if (state.activeMarket && state.activeMarket.id === marketId) {
      state.activeMarket = res.market;
      renderMarketModal();
    }
    renderTopbarState();
    await loadMarkets();
    if (fromPortfolio) await openPortfolioModal();
    toast(`Cashed out ${side} → +${fmtCurrency(res.quote.netReturn, currency)}`, 'ok');
  } catch (err) {
    toast(err.message, 'err');
  }
}

async function cancelLimitOrder(orderId, fromPortfolio = false) {
  try {
    const res = await api(`/api/orders/limit/${encodeURIComponent(orderId)}/cancel`, {
      method: 'POST',
      body: JSON.stringify({ userId: state.user.id })
    });
    state.user = res.user;
    if (state.activeMarket && res.market && state.activeMarket.id === res.market.id) {
      state.activeMarket = res.market;
      renderMarketModal();
    }
    renderTopbarState();
    if (fromPortfolio) await openPortfolioModal();
    toast(`Limit order cancelled · Refunded ${fmtCurrency(res.refunded, res.currency)}`, 'ok');
  } catch (err) {
    toast(err.message, 'err');
  }
}

/* --- Wallet & Multi-Chain USDT Hub --- */
async function openWalletModal(tab = 'sov') {
  state.walletTab = tab;
  if (state.web3Account && state.config) {
    const net = state.config.networks[state.selectedNetwork];
    state.web3UsdtBalance = await Web3Usdt.getUsdtBalance(state.web3Account, net);
  }
  renderWalletModal();
  $('#walletModal').classList.add('open');
}

function renderWalletModal() {
  const body = $('#walletModalBody');
  const nets = state.config?.networks || {};
  const net = nets[state.selectedNetwork] || Object.values(nets)[0];
  const vaultAddr = net?.kind === 'TRON' ? state.config.vaultAddresses.trc20 : state.config.vaultAddresses.evm;

  body.innerHTML = `
    <div class="modal-head">
      <div>
        <h2 class="modal-title">✦ ${esc(t('walletTitle'))}</h2>
        <div class="text-muted" style="font-size:12.5px;margin-top:4px;">
          Account: <strong class="mono">${esc(state.user.handle)}</strong> ·
          <span class="text-gold mono">${fmtNum(state.user.sovBalance, 0)} SOV</span> ·
          <span class="text-usdt mono">$${fmtNum(state.user.usdtBalance, 2)} USDT</span>
        </div>
      </div>
      <button class="modal-close" id="closeWalletModal" type="button">✕</button>
    </div>

    <div class="sub-tabs" id="walletTabs">
      <button type="button" class="${state.walletTab === 'sov' ? 'active' : ''}" data-wtab="sov">✦ ${esc(t('tabSovVault'))}</button>
      <button type="button" class="${state.walletTab === 'web3' ? 'active' : ''}" data-wtab="web3">🦊 ${esc(t('tabWeb3'))}</button>
      <button type="button" class="${state.walletTab === 'manual' ? 'active' : ''}" data-wtab="manual">₮ ${esc(t('tabManualUsdt'))}</button>
    </div>

    <div id="walletTabPane"></div>
  `;

  $('#closeWalletModal', body).onclick = () => closeModal('walletModal');
  $('#walletTabs', body).querySelectorAll('button').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.walletTab = btn.dataset.wtab;
      renderWalletModal();
    });
  });

  const pane = $('#walletTabPane', body);

  if (state.walletTab === 'sov') {
    pane.innerHTML = `
      <div style="display:flex;flex-direction:column;gap:14px;">
        <div class="info-banner">${esc(t('faucetDesc'))}</div>
        <div class="vault-box">
          <span>SOV Play Points Balance</span>
          <strong class="text-gold" style="font-size:18px;">${fmtNum(state.user.sovBalance, 0)} SOV</strong>
        </div>
        <button id="btnFaucet" type="button" class="btn btn-gold" style="padding:12px;">✦ ${esc(t('claimFaucet'))}</button>
      </div>
    `;
    $('#btnFaucet', pane).onclick = async () => {
      try {
        const res = await api('/api/faucet', { method: 'POST', body: JSON.stringify({ userId: state.user.id }) });
        state.user = res.user;
        renderTopbarState();
        renderWalletModal();
        toast(`+${fmtNum(res.credited, 0)} SOV credited!`, 'ok');
      } catch (err) {
        toast(err.message, 'err');
      }
    };
  } else if (state.walletTab === 'web3') {
    const evmNets = Object.values(nets).filter((n) => n.kind === 'EVM');
    pane.innerHTML = `
      <div style="display:flex;flex-direction:column;gap:14px;">
        <div class="info-banner">${esc(t('web3Desc'))}</div>
        <div class="two-col">
          <div class="field">
            <label><span>EVM Network</span><span>${net.isTestnet ? 'TESTNET (Safe)' : 'MAINNET'}</span></label>
            <select id="web3NetSelect">
              ${evmNets.map((n) => `<option value="${esc(n.key)}" ${n.key === state.selectedNetwork ? 'selected' : ''}>${esc(n.name)} (${esc(n.standard)})</option>`).join('')}
            </select>
          </div>
          <div class="field">
            <label><span>USDT Contract (${esc(net.standard)})</span></label>
            <input type="text" readonly value="${esc(net.usdtAddress)}" />
          </div>
        </div>

        <div class="vault-box">
          <div>
            <div class="text-muted" style="font-size:11px;">Connected EVM Wallet</div>
            <div>${state.web3Account ? esc(state.web3Account) : 'Not connected'}</div>
          </div>
          <div style="text-align:right;">
            <div class="text-muted" style="font-size:11px;">On-Chain USDT</div>
            <strong class="text-usdt">${state.web3UsdtBalance !== null ? fmtNum(state.web3UsdtBalance, 2) + ' USDT' : '--'}</strong>
          </div>
        </div>

        <div style="display:flex;gap:10px;flex-wrap:wrap;">
          <button id="btnConnectMeta" type="button" class="btn btn-gold">${state.web3Account ? 'Refresh MetaMask' : '🦊 ' + esc(t('connectWallet'))}</button>
          <button id="btnSwitchNet" type="button" class="btn btn-ghost">${esc(t('switchNet'))}</button>
        </div>

        <div class="field">
          <label><span>Deposit Amount (USDT) → SOVRA Treasury Vault</span><span class="mono">${esc(vaultAddr.slice(0, 10))}…</span></label>
          <div style="display:flex;gap:8px;">
            <input id="web3DepositAmt" type="number" min="1" step="any" value="50" />
            <button id="btnSendWeb3Usdt" type="button" class="btn btn-usdt">${esc(t('depositOnChain'))}</button>
          </div>
        </div>
      </div>
    `;

    $('#web3NetSelect', pane).onchange = async (e) => {
      state.selectedNetwork = e.target.value;
      if (state.web3Account) {
        state.web3UsdtBalance = await Web3Usdt.getUsdtBalance(state.web3Account, nets[state.selectedNetwork]);
      }
      renderWalletModal();
    };

    $('#btnConnectMeta', pane).onclick = async () => {
      try {
        const info = await Web3Usdt.connect();
        state.web3Account = info.address;
        const bound = await api('/api/auth/bind-wallet', {
          method: 'POST',
          body: JSON.stringify({ userId: state.user.id, walletAddress: info.address })
        });
        state.user = bound.user;
        localStorage.setItem('sovra_user_id', state.user.id);
        connectEvents();
        state.web3UsdtBalance = await Web3Usdt.getUsdtBalance(info.address, nets[state.selectedNetwork]);
        renderTopbarState();
        renderWalletModal();
        toast(`Wallet connected: ${info.address.slice(0, 8)}…`, 'ok');
      } catch (err) {
        toast(err.message, 'err');
      }
    };

    $('#btnSwitchNet', pane).onclick = async () => {
      try {
        await Web3Usdt.switchNetwork(nets[state.selectedNetwork]);
        toast(`Switched wallet to ${nets[state.selectedNetwork].name}`, 'ok');
      } catch (err) {
        toast(err.message, 'err');
      }
    };

    $('#btnSendWeb3Usdt', pane).onclick = async () => {
      try {
        if (!state.web3Account) throw new Error('Connect MetaMask first');
        const amt = Number($('#web3DepositAmt', pane).value);
        const curNet = nets[state.selectedNetwork];
        const txHash = await Web3Usdt.sendUsdtDeposit({
          from: state.web3Account,
          toVault: state.config.vaultAddresses.evm,
          amount: amt,
          net: curNet
        });
        await api('/api/usdt/transfers', {
          method: 'POST',
          body: JSON.stringify({
            userId: state.user.id,
            direction: 'DEPOSIT',
            network: curNet.key,
            amount: amt,
            address: state.web3Account,
            txHash,
            note: 'MetaMask ERC-20 direct deposit'
          })
        });
        toast(`USDT Tx submitted (${txHash.slice(0, 12)}…). Pending Oracle confirmation.`, 'ok');
      } catch (err) {
        toast(err.message, 'err');
      }
    };
  } else {
    pane.innerHTML = `
      <div style="display:flex;flex-direction:column;gap:16px;">
        <div class="field">
          <label><span>Settlement Network</span><span>${esc(net.standard)} ${net.isTestnet ? '(Testnet)' : '(Mainnet)'}</span></label>
          <select id="manualNetSelect">
            ${Object.values(nets).map((n) => `<option value="${esc(n.key)}" ${n.key === state.selectedNetwork ? 'selected' : ''}>${esc(n.name)} — ${esc(n.standard)}</option>`).join('')}
          </select>
        </div>

        <div>
          <div class="text-muted" style="font-size:12px;margin-bottom:6px;">${esc(t('vaultAddress'))} (${esc(net.standard)})</div>
          <div class="vault-box">
            <span>${esc(vaultAddr)}</span>
            <button id="btnCopyVault" type="button" class="btn btn-ghost" style="padding:5px 10px;font-size:12px;">${esc(t('copy'))}</button>
          </div>
        </div>

        <div class="two-col">
          <form id="depositForm" style="display:flex;flex-direction:column;gap:10px;background:var(--bg-card);padding:14px;border-radius:12px;border:1px solid var(--border-soft);">
            <strong class="text-usdt">↓ Deposit USDT</strong>
            <div class="field"><label><span>Amount (USDT)</span></label><input id="depAmt" type="number" min="1" step="any" value="100" required /></div>
            <div class="field"><label><span>Sender Address</span></label><input id="depAddr" type="text" value="${esc(state.web3Account || '0x000000000000000000000000000000000000dEaD')}" required /></div>
            <div class="field"><label><span>Tx Hash</span></label><input id="depHash" type="text" placeholder="0x... or Tron TxID" required /></div>
            <button type="submit" class="btn btn-usdt">${esc(t('manualDeposit'))}</button>
          </form>

          <form id="withdrawForm" style="display:flex;flex-direction:column;gap:10px;background:var(--bg-card);padding:14px;border-radius:12px;border:1px solid var(--border-soft);">
            <strong class="text-gold">↑ Withdraw USDT</strong>
            <div class="field"><label><span>Amount (Max: $${fmtNum(state.user.usdtBalance, 2)})</span></label><input id="wdAmt" type="number" min="1" step="any" value="10" required /></div>
            <div class="field"><label><span>Destination Address</span></label><input id="wdAddr" type="text" value="${esc(state.web3Account || '')}" placeholder="0x... or T..." required /></div>
            <button type="submit" class="btn btn-gold" style="margin-top:auto;">${esc(t('manualWithdraw'))}</button>
          </form>
        </div>
      </div>
    `;

    $('#manualNetSelect', pane).onchange = (e) => { state.selectedNetwork = e.target.value; renderWalletModal(); };
    $('#btnCopyVault', pane).onclick = () => {
      navigator.clipboard?.writeText(vaultAddr);
      toast(`${t('copied')}: ${vaultAddr.slice(0, 14)}…`, 'ok');
    };

    $('#depositForm', pane).onsubmit = async (e) => {
      e.preventDefault();
      try {
        await api('/api/usdt/transfers', {
          method: 'POST',
          body: JSON.stringify({
            userId: state.user.id,
            direction: 'DEPOSIT',
            network: state.selectedNetwork,
            amount: Number($('#depAmt', pane).value),
            address: $('#depAddr', pane).value,
            txHash: $('#depHash', pane).value
          })
        });
        toast('Deposit submitted! Confirm it in Oracle Console to credit USDT.', 'ok');
      } catch (err) {
        toast(err.message, 'err');
      }
    };

    $('#withdrawForm', pane).onsubmit = async (e) => {
      e.preventDefault();
      try {
        const res = await api('/api/usdt/transfers', {
          method: 'POST',
          body: JSON.stringify({
            userId: state.user.id,
            direction: 'WITHDRAW',
            network: state.selectedNetwork,
            amount: Number($('#wdAmt', pane).value),
            address: $('#wdAddr', pane).value
          })
        });
        state.user = res.user;
        renderTopbarState();
        renderWalletModal();
        toast('Withdrawal queued for settlement.', 'ok');
      } catch (err) {
        toast(err.message, 'err');
      }
    };
  }
}

/* --- Portfolio Modal --- */
async function openPortfolioModal() {
  try {
    const data = await api(`/api/portfolio?userId=${encodeURIComponent(state.user.id)}`);
    state.user = data.user;
    renderTopbarState();
    const body = $('#portfolioModalBody');
    body.innerHTML = `
      <div class="modal-head">
        <div>
          <h2 class="modal-title">✦ ${esc(t('portfolio'))} — ${esc(data.user.handle)}</h2>
          <div class="text-muted mono" style="font-size:12.5px;margin-top:4px;">
            SOV: <strong class="text-gold">${fmtNum(data.user.sovBalance, 0)}</strong> ·
            USDT: <strong class="text-usdt">$${fmtNum(data.user.usdtBalance, 2)}</strong> ·
            Trades: <strong>${data.user.tradesCount}</strong>
          </div>
        </div>
        <button class="modal-close" id="closePort" type="button">✕</button>
      </div>

      <h3 style="font-size:14px;margin-bottom:10px;">Active & Settled Bets</h3>
      ${data.positions.length ? `
        <table class="table" style="margin-bottom:20px;">
          <thead><tr><th>Market</th><th>Side</th><th>${esc(t('staked'))}</th><th>${esc(t('toWin'))}</th><th>${esc(t('cashOutNow'))}</th><th></th></tr></thead>
          <tbody>
            ${data.positions.map((p) => `
              <tr>
                <td style="cursor:pointer;" data-open-mkt="${esc(p.marketId)}">${esc(state.lang === 'vi' ? p.titleVi : p.title)}</td>
                <td><strong class="${p.side === 'YES' ? 'text-yes' : 'text-no'}">${esc(p.side)}</strong> <span class="mono ${p.currency === 'USDT' ? 'text-usdt' : 'text-gold'}" style="font-size:11px;">${esc(p.currency)}</span></td>
                <td class="mono">${fmtCurrency(p.costBasis, p.currency)}</td>
                <td class="mono text-yes"><strong>${fmtCurrency(p.potentialPayout, p.currency)}</strong></td>
                <td class="mono ${p.unrealizedPnl >= 0 ? 'text-yes' : 'text-no'}">${fmtCurrency(p.cashOutValue, p.currency)} (${p.unrealizedPnl >= 0 ? '+' : ''}${fmtCurrency(p.unrealizedPnl, p.currency)})</td>
                <td style="text-align:right;">
                  ${p.status !== 'OPEN'
                    ? `<span class="status-badge ${p.outcome === p.side ? 'yes' : 'no'}">${esc(p.outcome)}</span>`
                    : (p.allowCashOut !== false && Number(p.closesAt) > Date.now())
                      ? `<button type="button" class="btn btn-ghost btn-xs" title="${esc(t('cashOutTip'))}" data-p-cashout-mkt="${esc(p.marketId)}" data-p-cashout-cur="${esc(p.currency)}" data-p-cashout-side="${esc(p.side)}">${esc(t('cashOut'))}</button>`
                      : `<span class="lock-badge" title="${esc(p.allowCashOut === false ? t('cashOutLockedTip') : t('tradingClosedBanner'))}">🔒 ${esc(p.allowCashOut === false ? t('cashOutLocked') : t('awaitingOracle'))}</span>`}
                </td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      ` : `<div class="text-muted" style="margin-bottom:20px;">No bets yet. Click any market to place a prediction.</div>`}

      ${data.limitOrders && data.limitOrders.length ? `
        <h3 style="font-size:14px;margin-bottom:10px;">⏳ ${esc(t('openLimitOrders'))}</h3>
        <table class="table" style="margin-bottom:20px;">
          <thead><tr><th>Market</th><th>Side</th><th>${esc(t('target'))}</th><th>${esc(t('staked'))}</th><th>${esc(t('toWin'))}</th><th></th></tr></thead>
          <tbody>
            ${data.limitOrders.map((o) => `
              <tr>
                <td style="cursor:pointer;" data-open-mkt="${esc(o.market_id)}">${esc(state.lang === 'vi' ? o.title_vi : o.title)}</td>
                <td><strong class="${o.side === 'YES' ? 'text-yes' : 'text-no'}">${esc(o.side)}</strong> <span class="mono ${o.currency === 'USDT' ? 'text-usdt' : 'text-gold'}" style="font-size:11px;">${esc(o.currency)}</span></td>
                <td class="mono text-gold">${fmtCents(o.limit_price)} (${(1 / o.limit_price).toFixed(2)}x)</td>
                <td class="mono">${fmtCurrency(o.amount, o.currency)}</td>
                <td class="mono text-yes">${fmtCurrency(o.expected_payout, o.currency)}</td>
                <td style="text-align:right;"><button type="button" class="btn btn-no btn-xs" data-p-cancel="${esc(o.id)}">${esc(t('cancelOrder'))}</button></td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      ` : ''}

      <h3 style="font-size:14px;margin-bottom:10px;">USDT Deposit / Withdrawal History</h3>
      ${data.transfers.length ? `
        <table class="table">
          <thead><tr><th>Type</th><th>Network</th><th>Amount</th><th>Status</th><th>Tx Hash</th></tr></thead>
          <tbody>
            ${data.transfers.map((tr) => `
              <tr>
                <td><strong>${esc(tr.direction)}</strong></td>
                <td class="mono">${esc(tr.network)}</td>
                <td class="mono text-usdt">$${fmtNum(tr.amount, 2)}</td>
                <td><span class="status-badge ${tr.status === 'CONFIRMED' ? 'yes' : tr.status === 'REJECTED' ? 'no' : 'void'}">${esc(tr.status)}</span></td>
                <td class="mono text-muted">${tr.tx_hash ? esc(tr.tx_hash.slice(0, 14) + '…') : '-'}</td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      ` : `<div class="text-muted">No USDT transfers yet.</div>`}
    `;
    $('#closePort', body).onclick = () => closeModal('portfolioModal');
    body.querySelectorAll('[data-open-mkt]').forEach((row) => {
      row.onclick = () => { closeModal('portfolioModal'); openMarketModal(row.dataset.openMkt); };
    });
    body.querySelectorAll('[data-p-cashout-mkt]').forEach((btn) => {
      btn.onclick = () => cashOutPosition(btn.dataset.pCashoutMkt, btn.dataset.pCashoutCur, btn.dataset.pCashoutSide, true);
    });
    body.querySelectorAll('[data-p-cancel]').forEach((btn) => {
      btn.onclick = () => cancelLimitOrder(btn.dataset.pCancel, true);
    });
    $('#portfolioModal').classList.add('open');
  } catch (err) {
    toast(err.message, 'err');
  }
}

/* --- Leaderboard Modal --- */
async function openLeaderboardModal() {
  try {
    const data = await api(`/api/leaderboard?currency=${encodeURIComponent(state.currency)}`);
    const body = $('#leaderboardModalBody');
    body.innerHTML = `
      <div class="modal-head">
        <h2 class="modal-title">✦ Sovereign ${esc(t('leaderboard'))} (${esc(state.currency)})</h2>
        <button class="modal-close" id="closeLb" type="button">✕</button>
      </div>
      <table class="table">
        <thead><tr><th>#</th><th>Sovereign</th><th>Profit</th><th>Volume</th><th>Trades</th></tr></thead>
        <tbody>
          ${data.leaders.map((u, idx) => `
            <tr>
              <td class="mono ${idx < 3 ? 'text-gold' : 'text-muted'}">${idx === 0 ? '👑 1' : idx + 1}</td>
              <td><strong>${esc(u.handle)}</strong></td>
              <td class="mono ${u.profit >= 0 ? 'text-yes' : 'text-no'}">${u.profit >= 0 ? '+' : ''}${fmtCurrency(u.profit, state.currency)}</td>
              <td class="mono">${fmtCurrency(u.volume, state.currency)}</td>
              <td class="mono">${u.trades_count}</td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    `;
    $('#closeLb', body).onclick = () => closeModal('leaderboardModal');
    $('#leaderboardModal').classList.add('open');
  } catch (err) {
    toast(err.message, 'err');
  }
}

/* --- Oracle & Admin Console --- */
async function openOracleModal() {
  await renderOracleModal();
  $('#oracleModal').classList.add('open');
}

async function renderOracleModal() {
  const body = $('#oracleModalBody');
  if (!state.adminKey) {
    body.innerHTML = `
      <div class="modal-head">
        <h2 class="modal-title">✦ ${esc(t('adminTitle'))}</h2>
        <button class="modal-close" id="closeOracle" type="button">✕</button>
      </div>
      <div class="info-banner" style="margin-bottom:14px;">
        Oracle Console lets protocol operators launch new markets, confirm/reject custodial USDT transfers, and settle YES / NO / VOID outcomes.<br/>
        Default local dev key: <code class="mono">sovra-oracle-dev-key</code>
      </div>
      <form id="unlockForm" style="display:flex;gap:10px;">
        <input id="adminKeyInput" type="password" placeholder="Enter SOVRA_ADMIN_KEY" value="sovra-oracle-dev-key" style="flex:1;background:var(--bg-input);border:1px solid var(--border-soft);border-radius:10px;padding:10px 12px;" />
        <button type="submit" class="btn btn-gold">${esc(t('unlockAdmin'))}</button>
      </form>
    `;
    $('#closeOracle', body).onclick = () => closeModal('oracleModal');
    $('#unlockForm', body).onsubmit = async (e) => {
      e.preventDefault();
      const key = $('#adminKeyInput', body).value.trim();
      try {
        await api('/api/admin/transfers', { headers: { 'x-admin-key': key } });
        state.adminKey = key;
        sessionStorage.setItem('sovra_admin_key', key);
        renderOracleModal();
      } catch (err) {
        toast(err.message, 'err');
      }
    };
    return;
  }

  let transfers = [];
  try {
    const trData = await api('/api/admin/transfers', { headers: { 'x-admin-key': state.adminKey } });
    transfers = trData.transfers || [];
  } catch (err) {
    state.adminKey = '';
    sessionStorage.removeItem('sovra_admin_key');
    toast(err.message, 'err');
    return renderOracleModal();
  }

  body.innerHTML = `
    <div class="modal-head">
      <h2 class="modal-title">✦ ${esc(t('adminTitle'))}</h2>
      <button class="modal-close" id="closeOracle" type="button">✕</button>
    </div>
    <div class="sub-tabs" id="oracleTabs">
      <button type="button" class="${state.adminTab === 'create' ? 'active' : ''}" data-atab="create">+ ${esc(t('createMarket'))}</button>
      <button type="button" class="${state.adminTab === 'resolve' ? 'active' : ''}" data-atab="resolve">⚖ ${esc(t('resolveMarkets'))}</button>
      <button type="button" class="${state.adminTab === 'transfers' ? 'active' : ''}" data-atab="transfers">₮ ${esc(t('pendingTransfers'))} (${transfers.filter((x) => x.status === 'PENDING').length})</button>
    </div>
    <div id="oraclePane"></div>
  `;
  $('#closeOracle', body).onclick = () => closeModal('oracleModal');
  $('#oracleTabs', body).querySelectorAll('button').forEach((btn) => {
    btn.onclick = () => { state.adminTab = btn.dataset.atab; renderOracleModal(); };
  });

  const pane = $('#oraclePane', body);
  if (state.adminTab === 'create') {
    pane.innerHTML = `
      <form id="createMktForm" style="display:flex;flex-direction:column;gap:12px;">
        <div class="two-col">
          <div class="field"><label><span>Question (English)</span></label><input id="cmTitle" required placeholder="Will ETH surpass $5,000 before December 2027?" /></div>
          <div class="field"><label><span>Câu hỏi (Tiếng Việt)</span></label><input id="cmTitleVi" placeholder="ETH có vượt $5,000 trước tháng 12/2027 không?" /></div>
        </div>
        <div class="two-col">
          <div class="field">
            <label><span>Category</span></label>
            <select id="cmCat">
              <option>Crypto</option><option>Macro</option><option>AI & Tech</option><option>Geopolitics</option><option>Sports</option>
            </select>
          </div>
          <div class="field"><label><span>Initial YES Probability (0.05 – 0.95)</span></label><input id="cmProb" type="number" min="0.05" max="0.95" step="0.01" value="0.50" /></div>
        </div>
        <div class="two-col">
          <div class="field">
            <label><span>Betting Window (Auto-Close Timer)</span></label>
            <select id="cmDuration">
              <option value="43200">30 Days</option>
              <option value="10080">7 Days</option>
              <option value="1440">24 Hours</option>
              <option value="60">1 Hour</option>
              <option value="5">5 Minutes (Live Demo)</option>
              <option value="1">1 Minute (Quick Test)</option>
            </select>
          </div>
          <div class="field" style="justify-content:flex-end;">
            <label><span>Cash Out Policy</span></label>
            <label class="check-row" style="padding:10px 12px;background:var(--bg-input);border:1px solid var(--border-soft);border-radius:10px;">
              <input id="cmAllowCashOut" type="checkbox" checked />
              <span>${esc(t('allowCashOutLabel'))}</span>
            </label>
          </div>
        </div>

        <div class="oracle-rule-box">
          <label class="check-row">
            <input id="cmEnableAuto" type="checkbox" />
            <strong>⚡ Enable Auto-Oracle (Binance Spot Price Auto-Resolve &amp; Auto-Payout)</strong>
          </label>
          <div id="cmAutoFields" class="two-col" style="display:none;">
            <div class="field">
              <label><span>Binance Spot Symbol</span></label>
              <select id="cmAutoSymbol">
                <option value="BTCUSDT">BTCUSDT (Bitcoin)</option>
                <option value="ETHUSDT">ETHUSDT (Ethereum)</option>
                <option value="SOLUSDT">SOLUSDT (Solana)</option>
                <option value="BNBUSDT">BNBUSDT (BNB)</option>
                <option value="PAXGUSDT">PAXGUSDT (Gold)</option>
              </select>
            </div>
            <div class="field">
              <label><span>Condition</span></label>
              <select id="cmAutoCmp">
                <option value="GTE">Price &gt;= Target (YES)</option>
                <option value="LTE">Price &lt;= Target (YES)</option>
              </select>
            </div>
            <div class="field">
              <label><span>Target Price (USD)</span></label>
              <input id="cmAutoTarget" type="number" min="0.0001" step="any" placeholder="100000" />
            </div>
            <div class="field">
              <label><span>Trigger Mode</span></label>
              <select id="cmAutoMode">
                <option value="TOUCH">Touch Anytime (Instant YES if hit)</option>
                <option value="AT_CLOSE">Evaluate At Closing Time</option>
              </select>
            </div>
          </div>
        </div>

        <div class="field"><label><span>Resolution Rules &amp; Oracle Source</span></label><textarea id="cmDesc" rows="2" placeholder="Specify exact resolution criteria and data feed..."></textarea></div>
        <button type="submit" class="btn btn-gold" style="align-self:flex-start;padding:10px 20px;">✦ ${esc(t('createMarket'))}</button>
      </form>
    `;

    $('#cmEnableAuto', pane).onchange = (e) => {
      $('#cmAutoFields', pane).style.display = e.target.checked ? 'grid' : 'none';
    };

    $('#createMktForm', pane).onsubmit = async (e) => {
      e.preventDefault();
      try {
        const autoOn = $('#cmEnableAuto', pane).checked;
        const payload = {
          title: $('#cmTitle', pane).value,
          titleVi: $('#cmTitleVi', pane).value,
          category: $('#cmCat', pane).value,
          initialProb: Number($('#cmProb', pane).value),
          durationMinutes: Number($('#cmDuration', pane).value),
          allowCashOut: $('#cmAllowCashOut', pane).checked,
          description: $('#cmDesc', pane).value
        };
        if (autoOn) {
          payload.autoResolve = {
            provider: 'binance',
            symbol: $('#cmAutoSymbol', pane).value,
            comparator: $('#cmAutoCmp', pane).value,
            targetPrice: Number($('#cmAutoTarget', pane).value),
            mode: $('#cmAutoMode', pane).value
          };
        }
        await api('/api/markets', {
          method: 'POST',
          headers: { 'x-admin-key': state.adminKey },
          body: JSON.stringify(payload)
        });
        toast('New market launched!', 'ok');
        await loadMarkets();
        closeModal('oracleModal');
      } catch (err) {
        toast(err.message, 'err');
      }
    };
  } else if (state.adminTab === 'resolve') {
    const openMarkets = state.markets.filter((m) => m.status === 'OPEN');
    const rep = state.lastOracleReport;
    const priceList = rep && rep.prices
      ? Object.entries(rep.prices).map(([s, p]) => `${s}: $${Number(p).toLocaleString('en-US')}`).join(' · ')
      : '';
    pane.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:14px;">
        <div class="text-muted" style="font-size:12px;">
          ${rep
            ? `Last check: <strong>${new Date(rep.checkedAt).toLocaleTimeString()}</strong> · Checked ${rep.checked} auto-market(s)${priceList ? ` · <span class="mono text-gold">${esc(priceList)}</span>` : ''}`
            : 'Auto-Oracle checks live Binance spot prices automatically every 20s and auto-pays winners.'}
        </div>
        <button id="btnRunAutoOracle" type="button" class="btn btn-gold" style="padding:7px 13px;font-size:12px;">⚡ ${esc(t('runAutoOracle'))}</button>
      </div>
      ${openMarkets.length ? `
        <table class="table">
          <thead><tr><th>Market</th><th>Timer / Mode</th><th>SOV Prob</th><th>Action</th></tr></thead>
          <tbody>
            ${openMarkets.map((m) => `
              <tr>
                <td>
                  <div>${esc(marketTitle(m))}</div>
                  <div style="display:flex;gap:6px;margin-top:4px;flex-wrap:wrap;">
                    ${renderAutoOracleBadge(m)}
                    ${m.allowCashOut === false ? `<span class="lock-badge">🔒 ${esc(t('cashOutLocked'))}</span>` : ''}
                  </div>
                </td>
                <td>${renderCountdownChip(m)}</td>
                <td class="mono">${Math.round(m.pools.SOV.yesProb * 100)}% YES</td>
                <td style="display:flex;gap:6px;">
                  <button class="btn btn-yes" style="padding:5px 10px;font-size:12px;" data-res="${esc(m.id)}" data-out="YES">YES</button>
                  <button class="btn btn-no" style="padding:5px 10px;font-size:12px;" data-res="${esc(m.id)}" data-out="NO">NO</button>
                  <button class="btn btn-ghost" style="padding:5px 10px;font-size:12px;" data-res="${esc(m.id)}" data-out="VOID">VOID</button>
                </td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      ` : `<div class="text-muted">All markets resolved.</div>`}
    `;

    $('#btnRunAutoOracle', pane).onclick = async () => {
      try {
        const res = await api('/api/admin/oracle/check', {
          method: 'POST',
          headers: { 'x-admin-key': state.adminKey }
        });
        state.lastOracleReport = res.report;
        const resolvedCount = res.report.resolved?.length || 0;
        toast(
          resolvedCount
            ? `⚡ Auto-Oracle resolved ${resolvedCount} market(s) and paid winners!`
            : `Auto-Oracle checked ${res.report.checked} market(s) — no triggers hit yet.`,
          'ok'
        );
        await loadMarkets();
        renderOracleModal();
      } catch (err) {
        toast(err.message, 'err');
      }
    };

    pane.querySelectorAll('[data-res]').forEach((btn) => {
      btn.onclick = async () => {
        try {
          const res = await api(`/api/admin/markets/${btn.dataset.res}/resolve`, {
            method: 'POST',
            headers: { 'x-admin-key': state.adminKey },
            body: JSON.stringify({ outcome: btn.dataset.out })
          });
          toast(`Resolved ${btn.dataset.out}! Settled ${res.settledCount} position(s).`, 'ok');
          const sess = await api('/api/auth/session', { method: 'POST', body: JSON.stringify({ userId: state.user.id }) });
          state.user = sess.user;
          renderTopbarState();
          await loadMarkets();
          renderOracleModal();
        } catch (err) {
          toast(err.message, 'err');
        }
      };
    });
  } else {
    pane.innerHTML = transfers.length ? `
      <table class="table">
        <thead><tr><th>User</th><th>Type</th><th>Network</th><th>Amount</th><th>Status</th><th>Action</th></tr></thead>
        <tbody>
          ${transfers.map((tr) => `
            <tr>
              <td>${esc(tr.handle)}</td>
              <td><strong>${esc(tr.direction)}</strong></td>
              <td class="mono">${esc(tr.network)}</td>
              <td class="mono text-usdt">$${fmtNum(tr.amount, 2)}</td>
              <td><span class="status-badge ${tr.status === 'CONFIRMED' ? 'yes' : tr.status === 'REJECTED' ? 'no' : 'void'}">${esc(tr.status)}</span></td>
              <td>
                ${tr.status === 'PENDING' ? `
                  <button class="btn btn-yes" style="padding:5px 9px;font-size:12px;" data-rev="${esc(tr.id)}" data-dec="CONFIRMED">${esc(t('confirm'))}</button>
                  <button class="btn btn-no" style="padding:5px 9px;font-size:12px;" data-rev="${esc(tr.id)}" data-dec="REJECTED">${esc(t('reject'))}</button>
                ` : '<span class="text-muted">Done</span>'}
              </td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    ` : `<div class="text-muted">No USDT transfer requests yet.</div>`;

    pane.querySelectorAll('[data-rev]').forEach((btn) => {
      btn.onclick = async () => {
        try {
          const res = await api(`/api/admin/transfers/${btn.dataset.rev}/review`, {
            method: 'POST',
            headers: { 'x-admin-key': state.adminKey },
            body: JSON.stringify({ decision: btn.dataset.dec })
          });
          if (res.user.id === state.user.id) {
            state.user = res.user;
            renderTopbarState();
          }
          toast(`Transfer ${btn.dataset.dec}!`, 'ok');
          renderOracleModal();
        } catch (err) {
          toast(err.message, 'err');
        }
      };
    });
  }
}

init();
