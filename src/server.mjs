/**
 * SOVRA HTTP Server & JSON API (Zero-dependency Node 22 ESM)
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONFIG, USDT_NETWORKS } from './config.mjs';
import { createDatabase } from './db.mjs';
import { fetchBinancePrice, runOracleCycle } from './oracle.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');
const DEFAULT_DB_PATH = path.resolve(__dirname, '..', 'data', 'sovra.db');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.sol': 'text/plain; charset=utf-8'
};

function sendJson(res, status, data) {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(payload);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 512 * 1024) {
        reject(new Error('Payload too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function requireAdmin(req) {
  const key = req.headers['x-admin-key'];
  if (!key || key !== CONFIG.adminKey) {
    const err = new Error('Unauthorized: invalid Oracle/Admin key');
    err.statusCode = 401;
    throw err;
  }
}

export function createApp({
  dbPath = DEFAULT_DB_PATH,
  enableOracleWorker = false,
  oracleIntervalMs = 20000,
  priceFetcher = fetchBinancePrice
} = {}) {
  const store = createDatabase(dbPath);
  const sseClients = new Set();
  let lastOracleStatus = { checkedAt: null, prices: {}, resolved: [], errors: {} };
  let oracleBusy = false;

  function broadcast(event, payload, targetUserId = null) {
    if (!sseClients.size) return;
    const frame = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of sseClients) {
      if (targetUserId && client.userId !== targetUserId) continue;
      try {
        client.res.write(frame);
      } catch {
        sseClients.delete(client);
      }
    }
  }

  function broadcastMarketUpdate(marketId, extra = {}) {
    const market = store.getMarketSummary(marketId);
    if (!market) return;
    broadcast('market:update', {
      marketId,
      market,
      stats: store.getProtocolStats(),
      ts: Date.now(),
      ...extra
    });
  }

  function broadcastMarketResolved(result, meta = {}) {
    const market = store.getMarketSummary(result.market.id);
    broadcast('market:resolved', {
      marketId: result.market.id,
      outcome: result.market.outcome,
      market,
      stats: store.getProtocolStats(),
      settledCount: result.settledCount,
      affectedUsers: result.affectedUsers || [],
      expiredLimitOrders: result.expiredLimitOrders || [],
      autoResolved: Boolean(meta.autoResolved),
      reason: meta.reason || null,
      ts: Date.now()
    });
  }

  async function runOracleCheck(customNow) {
    if (oracleBusy) return lastOracleStatus;
    oracleBusy = true;
    try {
      const report = await runOracleCycle({
        store,
        priceFetcher,
        now: customNow ?? Date.now(),
        onMarketResolved: (res, meta) => broadcastMarketResolved(res, meta),
        onMarketClosed: (mkt) => {
          broadcast('market:closed', {
            marketId: mkt.id,
            market: mkt,
            stats: store.getProtocolStats(),
            ts: Date.now()
          });
        }
      });
      lastOracleStatus = report;
      return report;
    } finally {
      oracleBusy = false;
    }
  }

  // Keep SSE connections alive through proxies/browsers
  const heartbeatTimer = setInterval(() => {
    for (const client of sseClients) {
      try {
        client.res.write(': ping\n\n');
      } catch {
        sseClients.delete(client);
      }
    }
  }, 20000);
  heartbeatTimer.unref?.();

  let oracleTimer = null;
  if (enableOracleWorker) {
    oracleTimer = setInterval(() => {
      runOracleCheck().catch(() => {});
    }, Math.max(3000, oracleIntervalMs));
    oracleTimer.unref?.();
    // Run an initial non-blocking check shortly after startup
    const bootTimer = setTimeout(() => {
      runOracleCheck().catch(() => {});
    }, 2500);
    bootTimer.unref?.();
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      const pathname = decodeURIComponent(url.pathname);
      const method = req.method || 'GET';

      // --- API Routes ---
      if (pathname.startsWith('/api/')) {
        // Real-time Server-Sent Events stream for live multi-screen odds & fills
        if (method === 'GET' && pathname === '/api/events') {
          const userId = url.searchParams.get('userId') || null;
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no'
          });
          res.flushHeaders?.();
          const client = { res, userId };
          sseClients.add(client);
          res.write(`event: connected\ndata: ${JSON.stringify({ ts: Date.now(), clients: sseClients.size })}\n\n`);
          req.on('close', () => {
            sseClients.delete(client);
          });
          return;
        }

        if (method === 'GET' && pathname === '/api/config') {
          return sendJson(res, 200, {
            brand: 'SOVRA',
            tagline: 'Sovereign Prediction Protocol',
            defaultNetwork: CONFIG.defaultNetwork,
            startingSovPoints: CONFIG.startingSovPoints,
            faucetAmount: CONFIG.faucetAmount,
            vaultAddresses: CONFIG.vaultAddresses,
            contractAddress: CONFIG.contractAddress,
            networks: USDT_NETWORKS,
            stats: store.getProtocolStats(),
            oracleStatus: {
              lastCheckAt: lastOracleStatus.checkedAt,
              prices: lastOracleStatus.prices
            }
          });
        }

        if (method === 'POST' && pathname === '/api/auth/session') {
          const body = await readBody(req);
          const user = store.getOrCreateUser({
            userId: body.userId,
            handle: body.handle,
            walletAddress: body.walletAddress
          });
          return sendJson(res, 200, { user });
        }

        if (method === 'POST' && pathname === '/api/auth/bind-wallet') {
          const body = await readBody(req);
          const user = store.bindWallet(body.userId, body.walletAddress);
          return sendJson(res, 200, { user });
        }

        if (method === 'POST' && pathname === '/api/faucet') {
          const body = await readBody(req);
          const result = store.claimFaucet(body.userId);
          return sendJson(res, 200, result);
        }

        if (method === 'GET' && pathname === '/api/markets') {
          const markets = store.listMarkets({
            category: url.searchParams.get('category'),
            search: url.searchParams.get('q'),
            sort: url.searchParams.get('sort') || 'volume',
            status: url.searchParams.get('status') || 'ALL'
          });
          return sendJson(res, 200, { markets, stats: store.getProtocolStats() });
        }

        if (method === 'POST' && pathname === '/api/markets') {
          requireAdmin(req);
          const body = await readBody(req);
          const market = store.createMarket(body);
          broadcast('market:created', {
            market: store.getMarketSummary(market.id),
            stats: store.getProtocolStats(),
            ts: Date.now()
          });
          return sendJson(res, 201, { market });
        }

        const marketMatch = pathname.match(/^\/api\/markets\/([^/]+)$/);
        if (method === 'GET' && marketMatch) {
          const userId = url.searchParams.get('userId');
          const market = store.getMarketDetail(marketMatch[1], userId);
          if (!market) return sendJson(res, 404, { error: 'Market not found' });
          return sendJson(res, 200, { market });
        }

        const commentMatch = pathname.match(/^\/api\/markets\/([^/]+)\/comments$/);
        if (method === 'POST' && commentMatch) {
          const body = await readBody(req);
          const comment = store.addComment({
            marketId: commentMatch[1],
            userId: body.userId,
            body: body.body,
            sideBadge: body.sideBadge
          });
          broadcast('comment:new', { marketId: commentMatch[1], comment, ts: Date.now() });
          return sendJson(res, 201, { comment });
        }

        if (method === 'POST' && pathname === '/api/quote') {
          const body = await readBody(req);
          const quote = store.getQuote(body);
          return sendJson(res, 200, { quote });
        }

        if (method === 'POST' && pathname === '/api/trade') {
          const body = await readBody(req);
          const result = store.executeTrade(body);
          broadcastMarketUpdate(body.marketId, {
            trade: {
              id: result.tradeId,
              userId: body.userId,
              currency: String(body.currency || 'SOV').toUpperCase(),
              action: String(body.action || 'BUY').toUpperCase(),
              side: body.side,
              avgPrice: result.quote.avgPrice,
              yesProbBefore: result.quote.priceBefore.yes,
              yesProbAfter: result.quote.priceAfter.yes
            }
          });
          for (const filled of result.matchedLimitDetails || []) {
            broadcast('limit:filled', { ...filled, ts: Date.now() }, filled.userId);
          }
          return sendJson(res, 200, result);
        }

        if (method === 'POST' && pathname === '/api/orders/limit') {
          const body = await readBody(req);
          const result = store.placeLimitOrder(body);
          if (result.filledImmediately) {
            broadcastMarketUpdate(body.marketId, {
              trade: {
                id: result.tradeId,
                userId: body.userId,
                currency: String(body.currency || 'SOV').toUpperCase(),
                action: 'BUY',
                side: body.side,
                avgPrice: result.quote.avgPrice,
                yesProbBefore: result.quote.priceBefore.yes,
                yesProbAfter: result.quote.priceAfter.yes
              }
            });
            for (const filled of result.matchedLimitDetails || []) {
              broadcast('limit:filled', { ...filled, ts: Date.now() }, filled.userId);
            }
          }
          return sendJson(res, result.filledImmediately ? 200 : 201, result);
        }

        const cancelLimitMatch = pathname.match(/^\/api\/orders\/limit\/([^/]+)\/cancel$/);
        if (method === 'POST' && cancelLimitMatch) {
          const body = await readBody(req);
          const result = store.cancelLimitOrder({
            userId: body.userId,
            orderId: cancelLimitMatch[1]
          });
          return sendJson(res, 200, result);
        }

        if (method === 'GET' && pathname === '/api/portfolio') {
          const userId = url.searchParams.get('userId');
          if (!userId) return sendJson(res, 400, { error: 'userId is required' });
          return sendJson(res, 200, store.getPortfolio(userId));
        }

        if (method === 'GET' && pathname === '/api/leaderboard') {
          const currency = url.searchParams.get('currency') || 'SOV';
          return sendJson(res, 200, {
            currency,
            leaders: store.getLeaderboard(currency)
          });
        }

        if (method === 'POST' && pathname === '/api/usdt/transfers') {
          const body = await readBody(req);
          const result = store.createUsdtTransfer(body);
          return sendJson(res, 201, result);
        }

        // --- Admin / Oracle Endpoints ---
        if (method === 'GET' && pathname === '/api/admin/transfers') {
          requireAdmin(req);
          return sendJson(res, 200, { transfers: store.listPendingTransfers() });
        }

        const reviewMatch = pathname.match(/^\/api\/admin\/transfers\/([^/]+)\/review$/);
        if (method === 'POST' && reviewMatch) {
          requireAdmin(req);
          const body = await readBody(req);
          const result = store.reviewUsdtTransfer({
            transferId: reviewMatch[1],
            decision: body.decision,
            txHash: body.txHash
          });
          broadcast('transfer:reviewed', { transfer: result.transfer, user: result.user, ts: Date.now() }, result.user.id);
          return sendJson(res, 200, result);
        }

        const resolveMatch = pathname.match(/^\/api\/admin\/markets\/([^/]+)\/resolve$/);
        if (method === 'POST' && resolveMatch) {
          requireAdmin(req);
          const body = await readBody(req);
          const result = store.resolveMarket({
            marketId: resolveMatch[1],
            outcome: body.outcome
          });
          broadcastMarketResolved(result, { autoResolved: false });
          return sendJson(res, 200, result);
        }

        if (method === 'POST' && pathname === '/api/admin/oracle/check') {
          requireAdmin(req);
          const report = await runOracleCheck();
          return sendJson(res, 200, { report });
        }

        return sendJson(res, 404, { error: 'API route not found' });
      }

      // --- Static Frontend ---
      const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
      const fullPath = path.resolve(PUBLIC_DIR, rel);
      if (!fullPath.startsWith(PUBLIC_DIR)) {
        res.writeHead(403);
        return res.end('Forbidden');
      }

      const target = fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()
        ? fullPath
        : path.join(PUBLIC_DIR, 'index.html');

      const ext = path.extname(target).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Cache-Control': 'no-cache'
      });
      fs.createReadStream(target).pipe(res);
    } catch (err) {
      const status = err.statusCode || 400;
      sendJson(res, status, { error: err.message || 'Internal error' });
    }
  });

  server.on('close', () => {
    clearInterval(heartbeatTimer);
    if (oracleTimer) clearInterval(oracleTimer);
    for (const client of sseClients) {
      try { client.res.end(); } catch { /* ignore */ }
    }
    sseClients.clear();
  });

  return { server, store, runOracleCheck, broadcast };
}

// Run directly when executed as main entry
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { server } = createApp({ enableOracleWorker: true });
  server.listen(CONFIG.port, CONFIG.host, () => {
    console.log(`\n  ✦ SOVRA Prediction Protocol running at http://localhost:${CONFIG.port}`);
    console.log(`  ✦ Default Mode: SOV Play Points + ${CONFIG.defaultNetwork.toUpperCase()} USDT Adapter`);
    console.log(`  ✦ Real-Time SSE Stream: /api/events | Auto-Oracle Worker: ACTIVE`);
    console.log(`  ✦ Admin/Oracle Key: ${CONFIG.adminKey}\n`);
  });
}
