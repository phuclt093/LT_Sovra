import test from 'node:test';
import assert from 'node:assert/strict';
import { lmsrCost, lmsrPrices, quoteBuy, quoteSell, initialQuantities } from '../src/lmsr.mjs';
import { createApp } from '../src/server.mjs';
import { CONFIG } from '../src/config.mjs';

test('LMSR math: prices sum to 1, closed-form buy matches cost delta, numerically stable at high stakes', () => {
  const b = 800;
  const { qYes, qNo } = initialQuantities(0.64, b);
  const p = lmsrPrices(qYes, qNo, b);
  assert.ok(Math.abs(p.yes - 0.64) < 1e-6);
  assert.ok(Math.abs(p.yes + p.no - 1) < 1e-12);

  // Exact buy cost verification
  const buy = quoteBuy({ qYes, qNo, b, side: 'YES', amount: 500, feeBps: 50 });
  const costDelta = lmsrCost(buy.newQYes, buy.newQNo, b) - lmsrCost(qYes, qNo, b);
  assert.ok(Math.abs(costDelta - buy.netSpend) < 1e-6, `costDelta=${costDelta} vs netSpend=${buy.netSpend}`);
  assert.ok(buy.priceAfter.yes > buy.priceBefore.yes);

  // Round-trip sell returns strictly less than original gross spend due to protocol fees
  const sell = quoteSell({ qYes: buy.newQYes, qNo: buy.newQNo, b, side: 'YES', shares: buy.shares, feeBps: 50 });
  assert.ok(sell.netReturn < 500 && sell.netReturn > 490);
  assert.ok(Math.abs(sell.priceAfter.yes - p.yes) < 1e-6);

  // Extreme stake stability (no NaN / Infinity)
  const huge = quoteBuy({ qYes, qNo, b, side: 'NO', amount: 1_000_000, feeBps: 50 });
  assert.ok(Number.isFinite(huge.shares) && huge.shares > 990_000);
});

test('Full end-to-end API: SOV play-money trading, USDT deposit/confirm/trade/withdraw, and Oracle settlement', async () => {
  const { server, store } = createApp({ dbPath: ':memory:' });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  const req = async (path, opts = {}) => {
    const res = await fetch(`${base}${path}`, {
      headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
      ...opts
    });
    const data = await res.json();
    return { status: res.status, data };
  };

  try {
    // 1. Session creation credits 10,000 SOV play points and 0 USDT
    const sess = await req('/api/auth/session', { method: 'POST', body: JSON.stringify({ handle: 'TestSovereign' }) });
    assert.equal(sess.status, 200);
    const userId = sess.data.user.id;
    assert.equal(sess.data.user.sovBalance, CONFIG.startingSovPoints);
    assert.equal(sess.data.user.usdtBalance, 0);

    // 2. Faucet adds +2,500 SOV and enforces cooldown
    const faucet1 = await req('/api/faucet', { method: 'POST', body: JSON.stringify({ userId }) });
    assert.equal(faucet1.status, 200);
    assert.equal(faucet1.data.user.sovBalance, CONFIG.startingSovPoints + CONFIG.faucetAmount);
    const faucet2 = await req('/api/faucet', { method: 'POST', body: JSON.stringify({ userId }) });
    assert.equal(faucet2.status, 400);

    // 3. Create new market via Oracle Admin key
    const created = await req('/api/markets', {
      method: 'POST',
      headers: { 'x-admin-key': CONFIG.adminKey },
      body: JSON.stringify({
        title: 'Will SOVRA pass every automated test today?',
        titleVi: 'SOVRA có vượt qua toàn bộ kiểm thử tự động hôm nay?',
        category: 'AI & Tech',
        initialProb: 0.5
      })
    });
    assert.equal(created.status, 201);
    const mktId = created.data.market.id;

    // 4. Buy YES using SOV play points
    const buySov = await req('/api/trade', {
      method: 'POST',
      body: JSON.stringify({ userId, marketId: mktId, currency: 'SOV', action: 'BUY', side: 'YES', amount: 500 })
    });
    assert.equal(buySov.status, 200);
    assert.ok(buySov.data.quote.shares > 500);
    assert.ok(buySov.data.market.pools.SOV.yesProb > 0.5);

    // 5. Submit USDT deposit -> Oracle confirms -> user trades USDT pool
    const dep = await req('/api/usdt/transfers', {
      method: 'POST',
      body: JSON.stringify({
        userId,
        direction: 'DEPOSIT',
        network: 'amoy',
        amount: 250,
        address: '0x1111111111111111111111111111111111111111',
        txHash: '0xabcdef1234567890'
      })
    });
    assert.equal(dep.status, 201);
    const txId = dep.data.transfer.id;

    // Unauthorized review must fail
    const badRev = await req(`/api/admin/transfers/${txId}/review`, {
      method: 'POST',
      headers: { 'x-admin-key': 'wrong-key' },
      body: JSON.stringify({ decision: 'CONFIRMED' })
    });
    assert.equal(badRev.status, 401);

    const rev = await req(`/api/admin/transfers/${txId}/review`, {
      method: 'POST',
      headers: { 'x-admin-key': CONFIG.adminKey },
      body: JSON.stringify({ decision: 'CONFIRMED' })
    });
    assert.equal(rev.status, 200);
    assert.equal(rev.data.user.usdtBalance, 250);

    // Trade YES with 100 USDT
    const buyUsdt = await req('/api/trade', {
      method: 'POST',
      body: JSON.stringify({ userId, marketId: mktId, currency: 'USDT', action: 'BUY', side: 'YES', amount: 100 })
    });
    assert.equal(buyUsdt.status, 200);
    assert.equal(buyUsdt.data.user.usdtBalance, 150);
    const usdtShares = buyUsdt.data.quote.shares;
    assert.ok(usdtShares > 100);

    // 6. Resolve market YES -> verify automatic payout for both SOV & USDT pools
    const balBeforeResolve = buyUsdt.data.user;
    const resolved = await req(`/api/admin/markets/${mktId}/resolve`, {
      method: 'POST',
      headers: { 'x-admin-key': CONFIG.adminKey },
      body: JSON.stringify({ outcome: 'YES' })
    });
    assert.equal(resolved.status, 200);
    assert.equal(resolved.data.settledCount, 2);

    const portfolio = await req(`/api/portfolio?userId=${userId}`);
    assert.equal(portfolio.status, 200);
    assert.ok(portfolio.data.user.sovBalance > balBeforeResolve.sovBalance + 500);
    assert.ok(Math.abs(portfolio.data.user.usdtBalance - (150 + usdtShares)) < 1e-4);

    // 7. Request USDT withdrawal & test rejection refunds held balance
    const balNow = portfolio.data.user.usdtBalance;
    const wd = await req('/api/usdt/transfers', {
      method: 'POST',
      body: JSON.stringify({
        userId,
        direction: 'WITHDRAW',
        network: 'trc20',
        amount: 50,
        address: 'TNPeeaaFB7K9cmo4uQpcU32zGK8G1NYqeL'
      })
    });
    assert.equal(wd.status, 201);
    assert.ok(Math.abs(wd.data.user.usdtBalance - (balNow - 50)) < 1e-6);

    const wdRej = await req(`/api/admin/transfers/${wd.data.transfer.id}/review`, {
      method: 'POST',
      headers: { 'x-admin-key': CONFIG.adminKey },
      body: JSON.stringify({ decision: 'REJECTED' })
    });
    assert.equal(wdRej.status, 200);
    assert.ok(Math.abs(wdRej.data.user.usdtBalance - balNow) < 1e-6);
  } finally {
    server.close();
    store.close();
  }
});

test('Limit Orders (escrow, cancel refund, auto-match, oracle expiry) and clean 100% Cash Out', async () => {
  const { server, store } = createApp({ dbPath: ':memory:' });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  const req = async (path, opts = {}) => {
    const res = await fetch(`${base}${path}`, {
      headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
      ...opts
    });
    const data = await res.json();
    return { status: res.status, data };
  };

  try {
    const u1 = (await req('/api/auth/session', { method: 'POST', body: JSON.stringify({ handle: 'LimitAlice' }) })).data.user;
    const u2 = (await req('/api/auth/session', { method: 'POST', body: JSON.stringify({ handle: 'WhaleBob' }) })).data.user;

    // Create a fresh market at 50% YES with moderate liquidity so a trade moves price predictably
    const mkt = (await req('/api/markets', {
      method: 'POST',
      headers: { 'x-admin-key': CONFIG.adminKey },
      body: JSON.stringify({
        title: 'Will Limit Order matching trigger cleanly?',
        category: 'Crypto',
        initialProb: 0.5,
        liquiditySov: 1500
      })
    })).data.market;

    // 1. Place Limit YES @ 40¢ (below current 50¢) -> escrows 500 SOV as OPEN order
    const l1 = await req('/api/orders/limit', {
      method: 'POST',
      body: JSON.stringify({ userId: u1.id, marketId: mkt.id, currency: 'SOV', side: 'YES', amount: 500, limitPrice: 0.40 })
    });
    assert.equal(l1.status, 201);
    assert.equal(l1.data.filledImmediately, false);
    assert.equal(l1.data.user.sovBalance, CONFIG.startingSovPoints - 500);
    assert.equal(l1.data.market.userLimitOrders.length, 1);

    // 2. Cancel Limit order -> 100% refund
    const cancelled = await req(`/api/orders/limit/${l1.data.order.id}/cancel`, {
      method: 'POST',
      body: JSON.stringify({ userId: u1.id })
    });
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.data.user.sovBalance, CONFIG.startingSovPoints);
    assert.equal(cancelled.data.market.userLimitOrders.length, 0);

    // 3. Place another Limit YES @ 42¢, then WhaleBob buys NO pushing YES <= 42¢ -> auto-match!
    const l2 = await req('/api/orders/limit', {
      method: 'POST',
      body: JSON.stringify({ userId: u1.id, marketId: mkt.id, currency: 'SOV', side: 'YES', amount: 400, limitPrice: 0.42 })
    });
    assert.equal(l2.status, 201);
    const l3Unfilled = await req('/api/orders/limit', {
      method: 'POST',
      body: JSON.stringify({ userId: u1.id, marketId: mkt.id, currency: 'SOV', side: 'YES', amount: 200, limitPrice: 0.10 })
    });
    assert.equal(l3Unfilled.status, 201);

    const bobNo = await req('/api/trade', {
      method: 'POST',
      body: JSON.stringify({ userId: u2.id, marketId: mkt.id, currency: 'SOV', action: 'BUY', side: 'NO', amount: 900 })
    });
    assert.equal(bobNo.status, 200);
    assert.ok(bobNo.data.market.pools.SOV.yesProb <= 0.42);
    assert.ok(bobNo.data.matchedLimitOrders.includes(l2.data.order.id));

    // Verify Alice now owns the filled YES position (~947.6 payout) and still has l3Unfilled open
    const aliceMkt = (await req(`/api/markets/${mkt.id}?userId=${u1.id}`)).data.market;
    assert.equal(aliceMkt.userPositions.length, 1);
    assert.ok(aliceMkt.userPositions[0].potentialPayout > 900);
    assert.equal(aliceMkt.userLimitOrders.length, 1);

    // 4. Clean 100% Cash Out (shares: 'ALL') leaves ZERO dust positions
    const cashOut = await req('/api/trade', {
      method: 'POST',
      body: JSON.stringify({ userId: u1.id, marketId: mkt.id, currency: 'SOV', action: 'SELL', side: 'YES', shares: 'ALL' })
    });
    assert.equal(cashOut.status, 200);
    assert.equal(cashOut.data.market.userPositions.length, 0);

    // 5. Resolve market -> unfilled Limit order l3Unfilled (200 SOV) is auto-refunded
    const balBeforeResolve = cashOut.data.user.sovBalance;
    const resMkt = await req(`/api/admin/markets/${mkt.id}/resolve`, {
      method: 'POST',
      headers: { 'x-admin-key': CONFIG.adminKey },
      body: JSON.stringify({ outcome: 'NO' })
    });
    assert.equal(resMkt.status, 200);
    const alicePort = (await req(`/api/portfolio?userId=${u1.id}`)).data;
    assert.equal(alicePort.limitOrders.length, 0);
    assert.ok(Math.abs(alicePort.user.sovBalance - (balBeforeResolve + 200)) < 1e-6);
  } finally {
    server.close();
    store.close();
  }
});

test('Real-time SSE multi-screen broadcasts (market:update, limit:filled, market:resolved)', async () => {
  const { server, store } = createApp({ dbPath: ':memory:' });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  const req = async (path, opts = {}) => {
    const res = await fetch(`${base}${path}`, {
      headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
      ...opts
    });
    return { status: res.status, data: await res.json() };
  };

  const ac = new AbortController();
  try {
    const alice = (await req('/api/auth/session', { method: 'POST', body: JSON.stringify({ handle: 'ScreenAlice' }) })).data.user;
    const bob = (await req('/api/auth/session', { method: 'POST', body: JSON.stringify({ handle: 'ScreenBob' }) })).data.user;
    const mkt = (await req('/api/markets', {
      method: 'POST',
      headers: { 'x-admin-key': CONFIG.adminKey },
      body: JSON.stringify({ title: 'Will SSE live stream notify both screens?', initialProb: 0.5, liquiditySov: 1200 })
    })).data.market;

    // Alice opens Screen 1 SSE stream
    const sseRes = await fetch(`${base}/api/events?userId=${encodeURIComponent(alice.id)}`, { signal: ac.signal });
    assert.equal(sseRes.status, 200);
    assert.ok(sseRes.headers.get('content-type').includes('text/event-stream'));

    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    const events = [];

    const readUntil = async (predicate, timeoutMs = 3000) => {
      const deadline = Date.now() + timeoutMs;
      while (!predicate(events)) {
        if (Date.now() > deadline) throw new Error(`Timed out waiting for SSE event. Got: ${events.map((e) => e.event).join(', ')}`);
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n\n')) !== -1) {
          const chunk = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          let evName = 'message';
          let dataStr = '';
          for (const line of chunk.split('\n')) {
            if (line.startsWith('event:')) evName = line.slice(6).trim();
            else if (line.startsWith('data:')) dataStr += line.slice(5).trim();
          }
          if (dataStr) events.push({ event: evName, data: JSON.parse(dataStr) });
        }
      }
    };

    await readUntil((evs) => evs.some((e) => e.event === 'connected'));

    // Alice places a limit order YES @ 42¢
    const lim = await req('/api/orders/limit', {
      method: 'POST',
      body: JSON.stringify({ userId: alice.id, marketId: mkt.id, currency: 'SOV', side: 'YES', amount: 300, limitPrice: 0.42 })
    });
    assert.equal(lim.status, 201);

    // Bob trades NO from Screen 2 -> triggers market:update AND Alice's limit:filled
    const bobTrade = await req('/api/trade', {
      method: 'POST',
      body: JSON.stringify({ userId: bob.id, marketId: mkt.id, currency: 'SOV', action: 'BUY', side: 'NO', amount: 800 })
    });
    assert.equal(bobTrade.status, 200);

    await readUntil((evs) => evs.some((e) => e.event === 'market:update') && evs.some((e) => e.event === 'limit:filled'));
    const upd = events.find((e) => e.event === 'market:update' && e.data.marketId === mkt.id);
    assert.ok(upd && upd.data.market.pools.SOV.yesProb <= 0.42);
    const fill = events.find((e) => e.event === 'limit:filled');
    assert.equal(fill.data.userId, alice.id);
    assert.equal(fill.data.side, 'YES');

    // Oracle resolves YES -> Alice receives market:resolved event
    await req(`/api/admin/markets/${mkt.id}/resolve`, {
      method: 'POST',
      headers: { 'x-admin-key': CONFIG.adminKey },
      body: JSON.stringify({ outcome: 'YES' })
    });
    await readUntil((evs) => evs.some((e) => e.event === 'market:resolved' && e.data.marketId === mkt.id));
    const resEv = events.find((e) => e.event === 'market:resolved' && e.data.marketId === mkt.id);
    assert.equal(resEv.data.outcome, 'YES');
    assert.ok(resEv.data.affectedUsers.some((u) => u.userId === alice.id && u.payout > 700));
  } finally {
    ac.abort();
    server.close();
    store.close();
  }
});

test('Auto-Oracle price resolution, auto-payout, and allowCashOut=false enforcement', async () => {
  let mockPrices = { ETHUSDT: 3800, SOLUSDT: 180 };
  const { server, store, runOracleCheck } = createApp({
    dbPath: ':memory:',
    priceFetcher: async (sym) => {
      if (!(sym in mockPrices)) throw new Error(`Unknown ${sym}`);
      return mockPrices[sym];
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  const req = async (path, opts = {}) => {
    const res = await fetch(`${base}${path}`, {
      headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
      ...opts
    });
    return { status: res.status, data: await res.json() };
  };

  try {
    const trader = (await req('/api/auth/session', { method: 'POST', body: JSON.stringify({ handle: 'OracleTester' }) })).data.user;

    // 1. Create TOUCH Auto-Oracle market with allowCashOut=false
    const ethMkt = (await req('/api/markets', {
      method: 'POST',
      headers: { 'x-admin-key': CONFIG.adminKey },
      body: JSON.stringify({
        title: 'Will ETH touch $4,000 before deadline?',
        category: 'Crypto',
        initialProb: 0.5,
        allowCashOut: false,
        autoResolve: { provider: 'binance', symbol: 'ETHUSDT', comparator: 'GTE', targetPrice: 4000, mode: 'TOUCH' }
      })
    })).data.market;
    assert.equal(ethMkt.allowCashOut, false);
    assert.equal(ethMkt.autoResolve.symbol, 'ETHUSDT');

    // Bet YES with 500 SOV
    const bet = await req('/api/trade', {
      method: 'POST',
      body: JSON.stringify({ userId: trader.id, marketId: ethMkt.id, currency: 'SOV', action: 'BUY', side: 'YES', amount: 500 })
    });
    assert.equal(bet.status, 200);
    const balAfterBet = bet.data.user.sovBalance;

    // Attempt early Cash Out -> MUST be rejected because allowCashOut=false
    const deniedCashOut = await req('/api/trade', {
      method: 'POST',
      body: JSON.stringify({ userId: trader.id, marketId: ethMkt.id, currency: 'SOV', action: 'SELL', side: 'YES', shares: 'ALL' })
    });
    assert.equal(deniedCashOut.status, 400);
    assert.match(deniedCashOut.data.error, /Cash Out is disabled/i);

    // 2. Run Auto-Oracle at $3,800 -> stays OPEN
    const check1 = await req('/api/admin/oracle/check', {
      method: 'POST',
      headers: { 'x-admin-key': CONFIG.adminKey }
    });
    assert.equal(check1.status, 200);
    assert.equal(check1.data.report.resolved.length, 0);

    // 3. Price surges to $4,050 -> Auto-Oracle triggers YES & auto-pays trader!
    mockPrices.ETHUSDT = 4050;
    const check2 = await req('/api/admin/oracle/check', {
      method: 'POST',
      headers: { 'x-admin-key': CONFIG.adminKey }
    });
    assert.equal(check2.status, 200);
    assert.equal(check2.data.report.resolved.length, 1);
    assert.equal(check2.data.report.resolved[0].outcome, 'YES');

    const portAfter = (await req(`/api/portfolio?userId=${trader.id}`)).data;
    assert.ok(portAfter.user.sovBalance > balAfterBet + 950, 'Winner must be auto-paid on Auto-Oracle resolution');

    // 4. Create AT_CLOSE market that closes in 10 seconds -> simulate time passing past closesAt
    const solMkt = (await req('/api/markets', {
      method: 'POST',
      headers: { 'x-admin-key': CONFIG.adminKey },
      body: JSON.stringify({
        title: 'Will SOL close above $200 at expiry?',
        category: 'Crypto',
        closesAt: Date.now() + 10_000,
        autoResolve: { provider: 'binance', symbol: 'SOLUSDT', comparator: 'GTE', targetPrice: 200, mode: 'AT_CLOSE' }
      })
    })).data.market;

    // Before expiry: stays OPEN even if price >= 200
    mockPrices.SOLUSDT = 210;
    const repEarly = await runOracleCheck(Date.now());
    assert.equal(repEarly.resolved.length, 0);

    // After expiry with SOL = 180 (< 200): resolves NO
    mockPrices.SOLUSDT = 180;
    const repClosed = await runOracleCheck(solMkt.closesAt + 1000);
    assert.equal(repClosed.resolved.length, 1);
    assert.equal(repClosed.resolved[0].marketId, solMkt.id);
    assert.equal(repClosed.resolved[0].outcome, 'NO');
  } finally {
    server.close();
    store.close();
  }
});
