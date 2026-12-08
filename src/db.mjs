/**
 * SOVRA SQLite Persistence Layer (Node 22 native node:sqlite)
 * Handles users, dual balances (SOV Play Points + USDT), LMSR pools,
 * positions, trades, price history, USDT transfers, and market discussions.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { CONFIG } from './config.mjs';
import { initialQuantities, lmsrPrices, quoteBuy, quoteSell, quoteLimit } from './lmsr.mjs';

export function createDatabase(dbPath) {
  const dir = path.dirname(dbPath);
  if (dbPath !== ':memory:' && !fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      handle TEXT NOT NULL,
      wallet_address TEXT UNIQUE,
      sov_balance REAL NOT NULL DEFAULT 10000,
      usdt_balance REAL NOT NULL DEFAULT 0,
      total_profit_sov REAL NOT NULL DEFAULT 0,
      total_profit_usdt REAL NOT NULL DEFAULT 0,
      total_volume_sov REAL NOT NULL DEFAULT 0,
      total_volume_usdt REAL NOT NULL DEFAULT 0,
      trades_count INTEGER NOT NULL DEFAULT 0,
      wins_count INTEGER NOT NULL DEFAULT 0,
      last_faucet_at INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS markets (
      id TEXT PRIMARY KEY,
      slug TEXT UNIQUE NOT NULL,
      title TEXT NOT NULL,
      title_vi TEXT NOT NULL,
      category TEXT NOT NULL,
      description TEXT NOT NULL,
      description_vi TEXT NOT NULL,
      resolution_source TEXT NOT NULL,
      closes_at INTEGER NOT NULL,
      featured INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'OPEN', -- OPEN | RESOLVED | VOID
      outcome TEXT, -- YES | NO | VOID
      resolved_at INTEGER,
      -- Dual independent LMSR pools: SOV Play Points and USDT
      b_sov REAL NOT NULL DEFAULT 600,
      q_yes_sov REAL NOT NULL DEFAULT 0,
      q_no_sov REAL NOT NULL DEFAULT 0,
      volume_sov REAL NOT NULL DEFAULT 0,
      b_usdt REAL NOT NULL DEFAULT 500,
      q_yes_usdt REAL NOT NULL DEFAULT 0,
      q_no_usdt REAL NOT NULL DEFAULT 0,
      volume_usdt REAL NOT NULL DEFAULT 0,
      traders_count INTEGER NOT NULL DEFAULT 0,
      allow_cash_out INTEGER NOT NULL DEFAULT 1,
      auto_resolve_config TEXT,
      closed_notified INTEGER NOT NULL DEFAULT 0,
      created_by TEXT,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS positions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id),
      market_id TEXT NOT NULL REFERENCES markets(id),
      currency TEXT NOT NULL, -- SOV | USDT
      side TEXT NOT NULL,     -- YES | NO
      shares REAL NOT NULL DEFAULT 0,
      cost_basis REAL NOT NULL DEFAULT 0,
      claimed INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      UNIQUE(user_id, market_id, currency, side)
    );

    CREATE TABLE IF NOT EXISTS trades (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id),
      market_id TEXT NOT NULL REFERENCES markets(id),
      currency TEXT NOT NULL,
      action TEXT NOT NULL, -- BUY | SELL
      side TEXT NOT NULL,   -- YES | NO
      amount REAL NOT NULL,
      shares REAL NOT NULL,
      avg_price REAL NOT NULL,
      fee REAL NOT NULL,
      yes_prob_after REAL NOT NULL,
      tx_hash TEXT,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS price_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      market_id TEXT NOT NULL REFERENCES markets(id),
      currency TEXT NOT NULL,
      yes_prob REAL NOT NULL,
      volume REAL NOT NULL,
      ts INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS usdt_transfers (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id),
      direction TEXT NOT NULL, -- DEPOSIT | WITHDRAW
      network TEXT NOT NULL,
      amount REAL NOT NULL,
      address TEXT NOT NULL,
      tx_hash TEXT,
      status TEXT NOT NULL DEFAULT 'PENDING', -- PENDING | CONFIRMED | REJECTED
      note TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS comments (
      id TEXT PRIMARY KEY,
      market_id TEXT NOT NULL REFERENCES markets(id),
      user_id TEXT NOT NULL REFERENCES users(id),
      side_badge TEXT,
      body TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS limit_orders (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id),
      market_id TEXT NOT NULL REFERENCES markets(id),
      currency TEXT NOT NULL, -- SOV | USDT
      side TEXT NOT NULL,     -- YES | NO
      limit_price REAL NOT NULL,
      amount REAL NOT NULL,
      fee REAL NOT NULL,
      expected_payout REAL NOT NULL,
      status TEXT NOT NULL DEFAULT 'OPEN', -- OPEN | FILLED | CANCELLED | EXPIRED
      filled_at INTEGER,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_trades_market ON trades(market_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_history_market ON price_history(market_id, currency, ts ASC);
    CREATE INDEX IF NOT EXISTS idx_positions_user ON positions(user_id);
    CREATE INDEX IF NOT EXISTS idx_transfers_user ON usdt_transfers(user_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_limit_orders_market ON limit_orders(market_id, currency, status);
    CREATE INDEX IF NOT EXISTS idx_limit_orders_user ON limit_orders(user_id, created_at DESC);
  `);

  const count = db.prepare('SELECT COUNT(*) AS c FROM markets').get().c;
  if (count === 0) {
    seedInitialData(db);
  } else {
    // Safe schema migrations for existing dev DBs
    const mktCols = new Set(db.prepare('PRAGMA table_info(markets)').all().map((c) => c.name));
    if (!mktCols.has('allow_cash_out')) {
      db.exec('ALTER TABLE markets ADD COLUMN allow_cash_out INTEGER NOT NULL DEFAULT 1;');
    }
    if (!mktCols.has('auto_resolve_config')) {
      db.exec('ALTER TABLE markets ADD COLUMN auto_resolve_config TEXT;');
    }
    if (!mktCols.has('closed_notified')) {
      db.exec('ALTER TABLE markets ADD COLUMN closed_notified INTEGER NOT NULL DEFAULT 0;');
    }
    // Back-fill Auto-Oracle rule on seeded BTC $100k market if unset
    db.prepare(`
      UPDATE markets SET auto_resolve_config = ?
      WHERE id = 'mkt_btc_100k' AND auto_resolve_config IS NULL
    `).run(JSON.stringify({ provider: 'binance', symbol: 'BTCUSDT', comparator: 'GTE', targetPrice: 100000, mode: 'TOUCH' }));

    // Smooth migration for existing dev DBs: deepen thin pools while preserving exact probabilities
    const thinMarkets = db.prepare('SELECT id, b_sov, q_yes_sov, q_no_sov, b_usdt, q_yes_usdt, q_no_usdt FROM markets WHERE b_sov < 5000 OR b_usdt < 2500').all();
    const updPool = db.prepare('UPDATE markets SET b_sov = ?, q_yes_sov = ?, q_no_sov = ?, b_usdt = ?, q_yes_usdt = ?, q_no_usdt = ? WHERE id = ?');
    for (const m of thinMarkets) {
      const fSov = m.b_sov < 5000 ? 15 : 1;
      const fUsdt = m.b_usdt < 2500 ? 12 : 1;
      updPool.run(
        m.b_sov * fSov, m.q_yes_sov * fSov, m.q_no_sov * fSov,
        m.b_usdt * fUsdt, m.q_yes_usdt * fUsdt, m.q_no_usdt * fUsdt,
        m.id
      );
    }
    // Clean up dust positions (< 0.01 shares)
    db.prepare('UPDATE positions SET shares = 0, cost_basis = 0 WHERE shares > 0 AND shares < 0.01').run();
  }

  return new SovraStore(db);
}

function seedInitialData(db) {
  const now = Date.now();
  const DAY = 24 * 60 * 60 * 1000;

  // Seed sovereign demo traders for rich leaderboard & discussion
  const seedUsers = [
    { id: 'usr_sovereign', handle: 'Aurelius.eth', wallet: '0x9A4e2F81bC301980d3a548921F7B8824c1E90b41', sov: 28450, usdt: 4200, ps: 18450, pu: 1620, vs: 84200, vu: 19400, tc: 42, wc: 31 },
    { id: 'usr_pythia', handle: 'PythiaQuant', wallet: '0x3F2189cE0A77b4182D05c1129b7a440E993812dF', sov: 21900, usdt: 2850, ps: 11900, pu: 940, vs: 61500, vu: 12100, tc: 34, wc: 24 },
    { id: 'usr_kronos', handle: 'KronosDesk', wallet: '0x71E0a2911F00B638C2871e451D229f5B0731C9a0', sov: 17320, usdt: 1980, ps: 7320, pu: 510, vs: 43900, vu: 8650, tc: 27, wc: 18 },
    { id: 'usr_valkyrie', handle: 'ValkyrieAI', wallet: '0x58B4429dF10277a01C994302E091A65332d7E212', sov: 14850, usdt: 920, ps: 4850, pu: 220, vs: 29400, vu: 4300, tc: 19, wc: 12 }
  ];

  const insUser = db.prepare(`
    INSERT INTO users (id, handle, wallet_address, sov_balance, usdt_balance, total_profit_sov, total_profit_usdt, total_volume_sov, total_volume_usdt, trades_count, wins_count, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const u of seedUsers) {
    insUser.run(u.id, u.handle, u.wallet, u.sov, u.usdt, u.ps, u.pu, u.vs, u.vu, u.tc, u.wc, now - 30 * DAY);
  }

  const seedMarkets = [
    {
      id: 'mkt_btc_100k',
      slug: 'btc-above-100k-q2',
      title: 'Will Bitcoin (BTC) trade above $100,000 before June 30, 2027?',
      titleVi: 'Bitcoin (BTC) có vượt mốc $100,000 trước ngày 30/06/2027 không?',
      category: 'Crypto',
      description: 'Resolves YES if Binance BTC/USDT 1-minute candle prints a high >= $100,000.00 at any point prior to 23:59:59 UTC on June 30, 2027.',
      descriptionVi: 'Chốt YES nếu nến 1 phút BTC/USDT trên Binance chạm mức cao nhất >= $100,000.00 tại bất kỳ thời điểm nào trước 23:59:59 UTC ngày 30/06/2027.',
      source: 'Binance BTC/USDT Spot Index & Chainlink BTC/USD Feed',
      closesAt: now + 90 * DAY,
      featured: 1,
      pYes: 0.64,
      bSov: 22000,
      bUsdt: 12000,
      volSov: 148520,
      volUsdt: 62480,
      traders: 318,
      allowCashOut: 1,
      autoResolveConfig: JSON.stringify({ provider: 'binance', symbol: 'BTCUSDT', comparator: 'GTE', targetPrice: 100000, mode: 'TOUCH' }),
      curve: [0.46, 0.49, 0.52, 0.48, 0.55, 0.59, 0.57, 0.61, 0.66, 0.63, 0.64]
    },
    {
      id: 'mkt_fed_rate',
      slug: 'fed-rate-cut-next-fomc',
      title: 'Will the Federal Reserve cut interest rates by at least 25 bps at the next FOMC meeting?',
      titleVi: 'Cục Dự trữ Liên bang Mỹ (Fed) có hạ lãi suất tối thiểu 25 bps trong kỳ họp FOMC tới?',
      category: 'Macro',
      description: 'Resolves YES if the official Federal Reserve FOMC statement lowers the federal funds target range by 25 bps or more.',
      descriptionVi: 'Chốt YES nếu thông cáo chính thức của FOMC hạ biên độ lãi suất điều hành từ 0.25% trở lên.',
      source: 'FederalReserve.gov Official FOMC Statement',
      closesAt: now + 24 * DAY,
      featured: 0,
      pYes: 0.39,
      bSov: 18000,
      bUsdt: 10000,
      volSov: 92400,
      volUsdt: 41200,
      traders: 204,
      curve: [0.54, 0.51, 0.48, 0.45, 0.47, 0.42, 0.38, 0.41, 0.37, 0.39]
    },
    {
      id: 'mkt_pqc_nist',
      slug: 'major-l1-post-quantum-mainnet',
      title: 'Will a Top-10 L1 Blockchain activate NIST ML-DSA Post-Quantum signatures on Mainnet in 2027?',
      titleVi: 'Có blockchain Layer-1 nào trong Top 10 kích hoạt chữ ký chống lượng tử NIST ML-DSA trên Mainnet năm 2027?',
      category: 'AI & Tech',
      description: 'Resolves YES if any top-10 cryptocurrency by CoinGecko market cap enables native NIST FIPS 204 (ML-DSA) account/transaction signatures on production mainnet.',
      descriptionVi: 'Chốt YES nếu bất kỳ mạng Layer-1 nào thuộc Top 10 vốn hóa kích hoạt chữ ký hậu lượng tử NIST FIPS 204 (ML-DSA) gốc trên Mainnet.',
      source: 'Official Protocol Upgrade Release & Block Explorer Verification',
      closesAt: now + 180 * DAY,
      featured: 0,
      pYes: 0.72,
      bSov: 15000,
      bUsdt: 8000,
      volSov: 74900,
      volUsdt: 28950,
      traders: 165,
      curve: [0.35, 0.42, 0.49, 0.56, 0.61, 0.58, 0.65, 0.69, 0.71, 0.72]
    },
    {
      id: 'mkt_eth_sol_ratio',
      slug: 'sol-flip-eth-dex-volume',
      title: 'Will Solana weekly DEX volume exceed Ethereum Mainnet + L2s combined this month?',
      titleVi: 'Khối lượng DEX hàng tuần của Solana có vượt tổng Ethereum Mainnet + các L2 trong tháng này?',
      category: 'Crypto',
      description: 'Resolves YES if DefiLlama reports Solana 7-day DEX volume strictly greater than Ethereum + Arbitrum + Base + Optimism combined for any full UTC week this month.',
      descriptionVi: 'Chốt YES nếu dữ liệu DefiLlama ghi nhận khối lượng DEX 7 ngày của Solana lớn hơn tổng Ethereum + Arbitrum + Base + Optimism.',
      source: 'DefiLlama DEX Volume Dashboard',
      closesAt: now + 15 * DAY,
      featured: 0,
      pYes: 0.53,
      bSov: 16000,
      bUsdt: 9000,
      volSov: 61800,
      volUsdt: 24300,
      traders: 149,
      curve: [0.44, 0.47, 0.51, 0.56, 0.52, 0.49, 0.54, 0.55, 0.51, 0.53]
    },
    {
      id: 'mkt_ai_benchmark',
      slug: 'open-weights-ai-frontier-1',
      title: 'Will an open-weights AI model rank #1 overall on Chatbot Arena before Q3?',
      titleVi: 'Một mô hình AI mã nguồn mở (open-weights) có lên hạng #1 tổng thể trên Chatbot Arena trước Quý 3?',
      category: 'AI & Tech',
      description: 'Resolves YES if an openly downloadable weights model holds the sole #1 Elo score on LMSYS Chatbot Arena leaderboard for at least 72 consecutive hours.',
      descriptionVi: 'Chốt YES nếu có mô hình AI công bố trọng số mở giữ vị trí #1 duy nhất trên bảng xếp hạng LMSYS Chatbot Arena tối thiểu 72 giờ liên tục.',
      source: 'LMSYS Chatbot Arena Official Leaderboard',
      closesAt: now + 65 * DAY,
      featured: 0,
      pYes: 0.44,
      bSov: 14000,
      bUsdt: 7500,
      volSov: 53100,
      volUsdt: 17650,
      traders: 127,
      curve: [0.28, 0.31, 0.35, 0.33, 0.39, 0.42, 0.46, 0.43, 0.45, 0.44]
    },
    {
      id: 'mkt_gold_3500',
      slug: 'gold-spot-3500-oz',
      title: 'Will Spot Gold (XAU/USD) close a weekly candle above $3,500/oz this year?',
      titleVi: 'Vàng giao ngay (XAU/USD) có đóng nến tuần trên mốc $3,500/oz trong năm nay?',
      category: 'Macro',
      description: 'Resolves YES if TradingView OANDA XAUUSD weekly candle closes strictly above $3,500.00.',
      descriptionVi: 'Chốt YES nếu nến tuần XAUUSD (OANDA/TradingView) đóng cửa cao hơn $3,500.00.',
      source: 'LBMA / OANDA XAUUSD Weekly Close',
      closesAt: now + 120 * DAY,
      featured: 0,
      pYes: 0.58,
      bSov: 16000,
      bUsdt: 8500,
      volSov: 48600,
      volUsdt: 21900,
      traders: 112,
      curve: [0.41, 0.44, 0.48, 0.50, 0.53, 0.52, 0.55, 0.57, 0.59, 0.58]
    },
    {
      id: 'mkt_ucl_final',
      slug: 'ucl-winner-english-club',
      title: 'Will an English Premier League club win the upcoming UEFA Champions League title?',
      titleVi: 'Một câu lạc bộ Ngoại hạng Anh có vô địch UEFA Champions League mùa giải tới không?',
      category: 'Sports',
      description: 'Resolves YES if the official UEFA Champions League trophy winner is a club competing in the English Premier League.',
      descriptionVi: 'Chốt YES nếu đội vô địch chính thức UEFA Champions League là một đại diện của giải Ngoại hạng Anh.',
      source: 'UEFA.com Official Final Match Result',
      closesAt: now + 140 * DAY,
      featured: 0,
      pYes: 0.34,
      bSov: 14000,
      bUsdt: 7000,
      volSov: 39200,
      volUsdt: 15400,
      traders: 98,
      curve: [0.38, 0.36, 0.39, 0.35, 0.33, 0.31, 0.35, 0.34]
    },
    {
      id: 'mkt_eu_stablecoin',
      slug: 'usdt-mica-full-relist',
      title: 'Will Tether (USDT) obtain full EU MiCA e-money authorization before year-end?',
      titleVi: 'Tether (USDT) có đạt giấy phép MiCA đầy đủ tại Liên minh châu Âu trước cuối năm?',
      category: 'Geopolitics',
      description: 'Resolves YES if ESMA / EBA publishes an active MiCA EMT authorization for Tether-issued USDT across EEA exchanges.',
      descriptionVi: 'Chốt YES nếu cơ quan quản lý ESMA/EBA công bố cấp phép MiCA EMT chính thức cho đồng USDT tại khu vực EEA.',
      source: 'ESMA MiCA Interim Register & Official Tether Press Release',
      closesAt: now + 105 * DAY,
      featured: 0,
      pYes: 0.27,
      bSov: 14000,
      bUsdt: 7500,
      volSov: 44700,
      volUsdt: 19800,
      traders: 109,
      curve: [0.34, 0.32, 0.30, 0.28, 0.25, 0.29, 0.26, 0.27]
    }
  ];

  const insMkt = db.prepare(`
    INSERT INTO markets (
      id, slug, title, title_vi, category, description, description_vi, resolution_source,
      closes_at, featured, b_sov, q_yes_sov, q_no_sov, volume_sov,
      b_usdt, q_yes_usdt, q_no_usdt, volume_usdt, traders_count,
      allow_cash_out, auto_resolve_config, created_by, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const insHist = db.prepare(`
    INSERT INTO price_history (market_id, currency, yes_prob, volume, ts)
    VALUES (?, ?, ?, ?, ?)
  `);

  for (const m of seedMarkets) {
    const qSov = initialQuantities(m.pYes, m.bSov);
    const qUsdt = initialQuantities(m.pYes, m.bUsdt);
    insMkt.run(
      m.id, m.slug, m.title, m.titleVi, m.category, m.description, m.descriptionVi, m.source,
      m.closesAt, m.featured, m.bSov, qSov.qYes, qSov.qNo, m.volSov,
      m.bUsdt, qUsdt.qYes, qUsdt.qNo, m.volUsdt, m.traders,
      m.allowCashOut ?? 1, m.autoResolveConfig ?? null, 'usr_sovereign', now - 14 * DAY
    );

    const stepMs = Math.floor((14 * DAY) / m.curve.length);
    m.curve.forEach((prob, idx) => {
      const ts = now - (m.curve.length - 1 - idx) * stepMs;
      const ratio = (idx + 1) / m.curve.length;
      insHist.run(m.id, 'SOV', prob, Math.round(m.volSov * ratio), ts);
      insHist.run(m.id, 'USDT', Math.min(0.96, Math.max(0.04, prob + (idx % 2 === 0 ? 0.006 : -0.005))), Math.round(m.volUsdt * ratio), ts);
    });
  }

  const insComment = db.prepare(`
    INSERT INTO comments (id, market_id, user_id, side_badge, body, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  insComment.run('cmt_1', 'mkt_btc_100k', 'usr_sovereign', 'YES', 'ETF inflows + post-halving supply shock still favor an upside sweep above $100K. Keeping 64¢ YES.', now - 18 * 3600 * 1000);
  insComment.run('cmt_2', 'mkt_btc_100k', 'usr_pythia', 'NO', 'Macro liquidity is tightening near term. Buying NO around 36¢ gives asymmetric R:R for a hedge.', now - 6 * 3600 * 1000);
  insComment.run('cmt_3', 'mkt_pqc_nist', 'usr_valkyrie', 'YES', 'FIPS 204 (ML-DSA) finalized; multiple L1 research roadmaps already have PQ account abstraction in devnet.', now - 9 * 3600 * 1000);
}

export class SovraStore {
  constructor(db) {
    this.db = db;
  }

  close() {
    this.db.close();
  }

  getOrCreateUser({ userId, handle, walletAddress } = {}) {
    if (walletAddress) {
      const norm = walletAddress.trim();
      const byWallet = this.db.prepare('SELECT * FROM users WHERE LOWER(wallet_address) = LOWER(?)').get(norm);
      if (byWallet) return this._formatUser(byWallet);
    }
    if (userId) {
      const byId = this.db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
      if (byId) {
        if (walletAddress && !byId.wallet_address) {
          try {
            this.db.prepare('UPDATE users SET wallet_address = ? WHERE id = ?').run(walletAddress.trim(), byId.id);
            byId.wallet_address = walletAddress.trim();
          } catch {
            // wallet already bound to another user
          }
        }
        return this._formatUser(byId);
      }
    }

    const id = userId && /^usr_[a-zA-Z0-9_-]{4,40}$/.test(userId)
      ? userId
      : `usr_${crypto.randomBytes(6).toString('hex')}`;
    const displayHandle = (handle && handle.trim().slice(0, 28)) || (
      walletAddress
        ? `${walletAddress.slice(0, 6)}…${walletAddress.slice(-4)}`
        : `Sovereign_${id.slice(-4).toUpperCase()}`
    );

    const now = Date.now();
    this.db.prepare(`
      INSERT INTO users (id, handle, wallet_address, sov_balance, usdt_balance, created_at)
      VALUES (?, ?, ?, ?, 0, ?)
    `).run(id, displayHandle, walletAddress ? walletAddress.trim() : null, CONFIG.startingSovPoints, now);

    return this._formatUser(this.db.prepare('SELECT * FROM users WHERE id = ?').get(id));
  }

  bindWallet(userId, walletAddress) {
    const clean = String(walletAddress || '').trim();
    if (!/^0x[a-fA-F0-9]{40}$/.test(clean)) {
      throw new Error('Invalid EVM wallet address');
    }
    const existing = this.db.prepare('SELECT * FROM users WHERE LOWER(wallet_address) = LOWER(?)').get(clean);
    if (existing) {
      return this._formatUser(existing);
    }
    const current = this.db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
    if (!current) {
      return this.getOrCreateUser({ walletAddress: clean });
    }
    this.db.prepare('UPDATE users SET wallet_address = ? WHERE id = ?').run(clean, userId);
    return this._formatUser(this.db.prepare('SELECT * FROM users WHERE id = ?').get(userId));
  }

  claimFaucet(userId) {
    const user = this.db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
    if (!user) throw new Error('User not found');
    const now = Date.now();
    const waitMs = (user.last_faucet_at + CONFIG.faucetCooldownMs) - now;
    if (waitMs > 0) {
      const mins = Math.ceil(waitMs / 60000);
      throw new Error(`Faucet cooldown active (${mins}m remaining)`);
    }
    this.db.prepare('UPDATE users SET sov_balance = sov_balance + ?, last_faucet_at = ? WHERE id = ?')
      .run(CONFIG.faucetAmount, now, userId);
    return {
      credited: CONFIG.faucetAmount,
      user: this._formatUser(this.db.prepare('SELECT * FROM users WHERE id = ?').get(userId))
    };
  }

  listMarkets({ category, search, sort = 'volume', status } = {}) {
    const clauses = [];
    const params = [];
    if (category && category !== 'All') {
      clauses.push('category = ?');
      params.push(category);
    }
    if (status && status !== 'ALL') {
      clauses.push('status = ?');
      params.push(status);
    }
    if (search && search.trim()) {
      clauses.push('(LOWER(title) LIKE ? OR LOWER(title_vi) LIKE ? OR LOWER(category) LIKE ?)');
      const q = `%${search.trim().toLowerCase()}%`;
      params.push(q, q, q);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    let order = 'ORDER BY featured DESC, (volume_sov + volume_usdt * 10) DESC';
    if (sort === 'newest') order = 'ORDER BY created_at DESC';
    else if (sort === 'ending') order = 'ORDER BY closes_at ASC';
    else if (sort === 'traders') order = 'ORDER BY traders_count DESC';

    const rows = this.db.prepare(`SELECT * FROM markets ${where} ${order}`).all(...params);
    return rows.map((row) => this._formatMarket(row, true));
  }

  getMarketDetail(marketId, userId = null) {
    const row = this.db.prepare('SELECT * FROM markets WHERE id = ? OR slug = ?').get(marketId, marketId);
    if (!row) return null;
    const market = this._formatMarket(row, false);
    const historySov = this.db.prepare(
      'SELECT yes_prob AS p, volume AS v, ts FROM price_history WHERE market_id = ? AND currency = ? ORDER BY ts ASC LIMIT 240'
    ).all(row.id, 'SOV');
    const historyUsdt = this.db.prepare(
      'SELECT yes_prob AS p, volume AS v, ts FROM price_history WHERE market_id = ? AND currency = ? ORDER BY ts ASC LIMIT 240'
    ).all(row.id, 'USDT');

    const recentTrades = this.db.prepare(`
      SELECT t.*, u.handle FROM trades t
      JOIN users u ON u.id = t.user_id
      WHERE t.market_id = ?
      ORDER BY t.created_at DESC LIMIT 30
    `).all(row.id);

    const comments = this.db.prepare(`
      SELECT c.*, u.handle FROM comments c
      JOIN users u ON u.id = c.user_id
      WHERE c.market_id = ?
      ORDER BY c.created_at DESC LIMIT 40
    `).all(row.id);

    let userPositions = [];
    let userLimitOrders = [];
    if (userId) {
      const rawPos = this.db.prepare(
        'SELECT * FROM positions WHERE user_id = ? AND market_id = ? AND shares >= 0.01'
      ).all(userId, row.id);
      userPositions = rawPos.map((p) => {
        const pool = this._poolOf(row, p.currency);
        let cashOutValue = 0;
        if (row.status === 'OPEN') {
          try {
            cashOutValue = quoteSell({ qYes: pool.qYes, qNo: pool.qNo, b: pool.b, side: p.side, shares: p.shares }).netReturn;
          } catch {
            cashOutValue = 0;
          }
        } else if (row.status === 'RESOLVED') {
          cashOutValue = row.outcome === p.side ? p.shares : 0;
        } else {
          cashOutValue = p.cost_basis;
        }
        return {
          ...p,
          avgEntry: p.shares > 0 ? p.cost_basis / p.shares : 0,
          potentialPayout: p.shares,
          potentialProfit: Math.max(0, p.shares - p.cost_basis),
          multiplier: p.cost_basis > 0 ? p.shares / p.cost_basis : 0,
          cashOutValue,
          cashOutPnl: cashOutValue - p.cost_basis
        };
      });
      userLimitOrders = this.db.prepare(
        "SELECT * FROM limit_orders WHERE user_id = ? AND market_id = ? AND status = 'OPEN' ORDER BY created_at DESC"
      ).all(userId, row.id);
    }

    return {
      ...market,
      history: { SOV: historySov, USDT: historyUsdt },
      recentTrades,
      comments,
      userPositions,
      userLimitOrders
    };
  }

  createMarket({
    title,
    titleVi,
    category,
    description,
    descriptionVi,
    resolutionSource,
    closesAt,
    durationMinutes,
    initialProb = 0.5,
    liquiditySov = 15000,
    liquidityUsdt = 8000,
    allowCashOut = true,
    autoResolve = null,
    createdBy = 'usr_sovereign'
  }) {
    if (!title || title.trim().length < 8) throw new Error('Market title must be at least 8 characters');
    const cleanTitle = title.trim();
    const id = `mkt_${crypto.randomBytes(5).toString('hex')}`;
    const slug = `${cleanTitle.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 42)}-${id.slice(-4)}`;
    const now = Date.now();
    const durMin = Number(durationMinutes);
    const closeTs = Number(closesAt) || (durMin > 0 ? now + Math.round(durMin * 60 * 1000) : now + 30 * 24 * 60 * 60 * 1000);
    const bSov = Math.max(100, Number(liquiditySov) || 15000);
    const bUsdt = Math.max(100, Number(liquidityUsdt) || 8000);
    const p0 = Math.min(0.95, Math.max(0.05, Number(initialProb) || 0.5));
    const qSov = initialQuantities(p0, bSov);
    const qUsdt = initialQuantities(p0, bUsdt);
    const allowCashOutInt = allowCashOut === false || allowCashOut === 0 ? 0 : 1;

    let autoResolveJson = null;
    if (autoResolve && typeof autoResolve === 'object' && autoResolve.symbol) {
      const symbol = String(autoResolve.symbol).toUpperCase().replace(/[^A-Z0-9]/g, '');
      const targetPrice = Number(autoResolve.targetPrice);
      const comparator = String(autoResolve.comparator || 'GTE').toUpperCase() === 'LTE' ? 'LTE' : 'GTE';
      const mode = String(autoResolve.mode || 'TOUCH').toUpperCase() === 'AT_CLOSE' ? 'AT_CLOSE' : 'TOUCH';
      if (symbol.length < 4 || symbol.length > 16) throw new Error('Invalid Auto-Oracle symbol (e.g. BTCUSDT)');
      if (!(targetPrice > 0 && Number.isFinite(targetPrice))) throw new Error('Auto-Oracle target price must be > 0');
      autoResolveJson = JSON.stringify({ provider: 'binance', symbol, comparator, targetPrice, mode });
    }

    const defaultSource = autoResolveJson
      ? `Auto-Oracle · Binance Spot (${JSON.parse(autoResolveJson).symbol})`
      : 'SOVRA Decentralized Oracle Consensus';

    this.db.prepare(`
      INSERT INTO markets (
        id, slug, title, title_vi, category, description, description_vi, resolution_source,
        closes_at, featured, b_sov, q_yes_sov, q_no_sov, volume_sov,
        b_usdt, q_yes_usdt, q_no_usdt, volume_usdt, traders_count,
        allow_cash_out, auto_resolve_config, created_by, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, 0, ?, ?, ?, 0, 0, ?, ?, ?, ?)
    `).run(
      id, slug, cleanTitle, (titleVi || cleanTitle).trim(), category || 'Crypto',
      (description || 'Resolves YES if the stated condition is verified by the designated oracle source before expiry.').trim(),
      (descriptionVi || description || 'Chốt YES nếu điều kiện nêu trên được nguồn Oracle xác nhận trước hạn kết thúc.').trim(),
      (resolutionSource || defaultSource).trim(),
      closeTs, bSov, qSov.qYes, qSov.qNo, bUsdt, qUsdt.qYes, qUsdt.qNo,
      allowCashOutInt, autoResolveJson, createdBy, now
    );

    this.db.prepare('INSERT INTO price_history (market_id, currency, yes_prob, volume, ts) VALUES (?, ?, ?, 0, ?)').run(id, 'SOV', p0, now);
    this.db.prepare('INSERT INTO price_history (market_id, currency, yes_prob, volume, ts) VALUES (?, ?, ?, 0, ?)').run(id, 'USDT', p0, now);

    return this.getMarketDetail(id);
  }

  getQuote({ marketId, currency = 'SOV', action = 'BUY', orderType = 'MARKET', side = 'YES', amount, shares, limitPrice }) {
    const cur = this._normCurrency(currency);
    const row = this.db.prepare('SELECT * FROM markets WHERE id = ?').get(marketId);
    if (!row) throw new Error('Market not found');
    const pool = this._poolOf(row, cur);
    if (action === 'BUY' && String(orderType).toUpperCase() === 'LIMIT') {
      const prices = lmsrPrices(pool.qYes, pool.qNo, pool.b);
      const currentPrice = side === 'YES' ? prices.yes : prices.no;
      return quoteLimit({ side, amount: Number(amount), limitPrice: Number(limitPrice), currentPrice });
    }
    if (action === 'BUY') {
      return quoteBuy({ qYes: pool.qYes, qNo: pool.qNo, b: pool.b, side, amount: Number(amount) });
    }
    if (action === 'SELL') {
      return quoteSell({ qYes: pool.qYes, qNo: pool.qNo, b: pool.b, side, shares: Number(shares) });
    }
    throw new Error('Invalid trade action');
  }

  executeTrade({ userId, marketId, currency = 'SOV', action = 'BUY', side = 'YES', amount, shares, txHash = null }) {
    const cur = this._normCurrency(currency);
    if (side !== 'YES' && side !== 'NO') throw new Error('Side must be YES or NO');
    if (action !== 'BUY' && action !== 'SELL') throw new Error('Action must be BUY or SELL');

    const now = Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const user = this.db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
      if (!user) throw new Error('User not found');

      const market = this.db.prepare('SELECT * FROM markets WHERE id = ?').get(marketId);
      if (!market) throw new Error('Market not found');
      if (market.status !== 'OPEN') throw new Error('Market is no longer open for trading');
      if (market.closes_at <= now) throw new Error('Market trading period has closed');

      const pool = this._poolOf(market, cur);
      const balCol = cur === 'SOV' ? 'sov_balance' : 'usdt_balance';
      const volCol = cur === 'SOV' ? 'total_volume_sov' : 'total_volume_usdt';
      const mktVolCol = cur === 'SOV' ? 'volume_sov' : 'volume_usdt';
      const qYesCol = cur === 'SOV' ? 'q_yes_sov' : 'q_yes_usdt';
      const qNoCol = cur === 'SOV' ? 'q_no_sov' : 'q_no_usdt';

      const priorCount = this.db.prepare('SELECT COUNT(*) AS c FROM trades WHERE market_id = ? AND user_id = ?').get(marketId, userId).c;

      let quote;
      let tradeAmount;
      let tradeShares;

      if (action === 'BUY') {
        const amt = Number(amount);
        if (!(amt >= 1)) throw new Error(`Minimum order is 1 ${cur}`);
        if (user[balCol] + 1e-9 < amt) {
          throw new Error(`Insufficient ${cur} balance (available: ${user[balCol].toFixed(2)} ${cur})`);
        }
        quote = quoteBuy({ qYes: pool.qYes, qNo: pool.qNo, b: pool.b, side, amount: amt });
        tradeAmount = amt;
        tradeShares = quote.shares;

        this.db.prepare(`UPDATE users SET ${balCol} = ${balCol} - ?, ${volCol} = ${volCol} + ?, trades_count = trades_count + 1 WHERE id = ?`)
          .run(amt, amt, userId);

        const pos = this.db.prepare('SELECT * FROM positions WHERE user_id = ? AND market_id = ? AND currency = ? AND side = ?')
          .get(userId, marketId, cur, side);
        if (pos) {
          this.db.prepare('UPDATE positions SET shares = shares + ?, cost_basis = cost_basis + ?, updated_at = ? WHERE id = ?')
            .run(tradeShares, amt, now, pos.id);
        } else {
          this.db.prepare(`
            INSERT INTO positions (id, user_id, market_id, currency, side, shares, cost_basis, claimed, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)
          `).run(`pos_${crypto.randomBytes(6).toString('hex')}`, userId, marketId, cur, side, tradeShares, amt, now);
        }
      } else {
        if (market.allow_cash_out === 0) {
          throw new Error('Early Cash Out is disabled for this market (hold until resolution)');
        }
        const pos = this.db.prepare('SELECT * FROM positions WHERE user_id = ? AND market_id = ? AND currency = ? AND side = ?')
          .get(userId, marketId, cur, side);
        if (!pos || pos.shares < 0.01) {
          throw new Error('No active position to cash out');
        }
        const sh = shares === 'ALL' || shares === undefined || shares === null ? pos.shares : Number(shares);
        if (!(sh > 0.0001)) throw new Error('Invalid share quantity');
        if (pos.shares + 0.01 < sh) {
          throw new Error('Insufficient shares to sell');
        }
        const isFullClose = sh >= pos.shares * 0.999 || (pos.shares - sh) < 0.01;
        const sellQty = isFullClose ? pos.shares : Math.min(sh, pos.shares);
        quote = quoteSell({ qYes: pool.qYes, qNo: pool.qNo, b: pool.b, side, shares: sellQty });
        tradeAmount = quote.netReturn;
        tradeShares = sellQty;

        const costReduced = isFullClose ? pos.cost_basis : (pos.shares > 0 ? pos.cost_basis * (sellQty / pos.shares) : 0);
        const realizedPnl = tradeAmount - costReduced;
        const pnlCol = cur === 'SOV' ? 'total_profit_sov' : 'total_profit_usdt';

        this.db.prepare(`UPDATE users SET ${balCol} = ${balCol} + ?, ${volCol} = ${volCol} + ?, ${pnlCol} = ${pnlCol} + ?, trades_count = trades_count + 1 WHERE id = ?`)
          .run(tradeAmount, tradeAmount, realizedPnl, userId);

        const remShares = isFullClose ? 0 : Math.max(0, pos.shares - sellQty);
        const remCost = isFullClose ? 0 : Math.max(0, pos.cost_basis - costReduced);
        this.db.prepare('UPDATE positions SET shares = ?, cost_basis = ?, updated_at = ? WHERE id = ?')
          .run(remShares, remCost, now, pos.id);
      }

      const newVol = market[mktVolCol] + tradeAmount;
      const incTrader = priorCount === 0 ? 1 : 0;
      this.db.prepare(`
        UPDATE markets SET ${qYesCol} = ?, ${qNoCol} = ?, ${mktVolCol} = ?, traders_count = traders_count + ? WHERE id = ?
      `).run(quote.newQYes, quote.newQNo, newVol, incTrader, marketId);

      const tradeId = `trd_${crypto.randomBytes(6).toString('hex')}`;
      this.db.prepare(`
        INSERT INTO trades (id, user_id, market_id, currency, action, side, amount, shares, avg_price, fee, yes_prob_after, tx_hash, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(tradeId, userId, marketId, cur, action, side, tradeAmount, tradeShares, quote.avgPrice, quote.fee, quote.priceAfter.yes, txHash, now);

      this.db.prepare('INSERT INTO price_history (market_id, currency, yes_prob, volume, ts) VALUES (?, ?, ?, ?, ?)')
        .run(marketId, cur, quote.priceAfter.yes, newVol, now);

      const matchedLimitDetails = this._matchLimitOrders(marketId, cur, quote.priceAfter, now);
      const matchedLimitOrders = matchedLimitDetails.map((m) => m.orderId);

      this.db.exec('COMMIT');

      return {
        tradeId,
        quote,
        matchedLimitOrders,
        matchedLimitDetails,
        user: this._formatUser(this.db.prepare('SELECT * FROM users WHERE id = ?').get(userId)),
        market: this.getMarketDetail(marketId, userId)
      };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  _matchLimitOrders(marketId, cur, prices, now) {
    const openOrders = this.db.prepare(`
      SELECT * FROM limit_orders
      WHERE market_id = ? AND currency = ? AND status = 'OPEN'
      ORDER BY created_at ASC
    `).all(marketId, cur);

    const volCol = cur === 'SOV' ? 'total_volume_sov' : 'total_volume_usdt';
    const mktVolCol = cur === 'SOV' ? 'volume_sov' : 'volume_usdt';
    const filled = [];

    for (const ord of openOrders) {
      const curPrice = ord.side === 'YES' ? prices.yes : prices.no;
      if (curPrice <= ord.limit_price + 1e-9) {
        const shares = ord.expected_payout;
        const pos = this.db.prepare('SELECT * FROM positions WHERE user_id = ? AND market_id = ? AND currency = ? AND side = ?')
          .get(ord.user_id, marketId, cur, ord.side);
        if (pos) {
          this.db.prepare('UPDATE positions SET shares = shares + ?, cost_basis = cost_basis + ?, updated_at = ? WHERE id = ?')
            .run(shares, ord.amount, now, pos.id);
        } else {
          this.db.prepare(`
            INSERT INTO positions (id, user_id, market_id, currency, side, shares, cost_basis, claimed, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)
          `).run(`pos_${crypto.randomBytes(6).toString('hex')}`, ord.user_id, marketId, cur, ord.side, shares, ord.amount, now);
        }

        this.db.prepare(`UPDATE users SET ${volCol} = ${volCol} + ?, trades_count = trades_count + 1 WHERE id = ?`)
          .run(ord.amount, ord.user_id);
        this.db.prepare(`UPDATE markets SET ${mktVolCol} = ${mktVolCol} + ? WHERE id = ?`)
          .run(ord.amount, marketId);
        this.db.prepare("UPDATE limit_orders SET status = 'FILLED', filled_at = ? WHERE id = ?")
          .run(now, ord.id);

        this.db.prepare(`
          INSERT INTO trades (id, user_id, market_id, currency, action, side, amount, shares, avg_price, fee, yes_prob_after, tx_hash, created_at)
          VALUES (?, ?, ?, ?, 'LIMIT', ?, ?, ?, ?, ?, ?, NULL, ?)
        `).run(`trd_${crypto.randomBytes(6).toString('hex')}`, ord.user_id, marketId, cur, ord.side, ord.amount, shares, ord.limit_price, ord.fee, prices.yes, now);

        filled.push({
          orderId: ord.id,
          userId: ord.user_id,
          marketId,
          currency: cur,
          side: ord.side,
          amount: ord.amount,
          limitPrice: ord.limit_price,
          expectedPayout: shares
        });
      }
    }
    return filled;
  }

  placeLimitOrder({ userId, marketId, currency = 'SOV', side = 'YES', amount, limitPrice }) {
    const cur = this._normCurrency(currency);
    if (side !== 'YES' && side !== 'NO') throw new Error('Side must be YES or NO');
    const amt = Number(amount);
    if (!(amt >= 1)) throw new Error(`Minimum order is 1 ${cur}`);
    const lp = Number(limitPrice);
    if (!(lp >= 0.02 && lp <= 0.98)) throw new Error('Limit price must be between 2¢ and 98¢');

    const market = this.db.prepare('SELECT * FROM markets WHERE id = ?').get(marketId);
    if (!market) throw new Error('Market not found');
    if (market.status !== 'OPEN') throw new Error('Market is no longer open for trading');
    if (market.closes_at <= Date.now()) throw new Error('Market trading period has closed');

    const pool = this._poolOf(market, cur);
    const prices = lmsrPrices(pool.qYes, pool.qNo, pool.b);
    const curPrice = side === 'YES' ? prices.yes : prices.no;

    // If current market price is already at or better than limitPrice, fill immediately at best market price
    if (curPrice <= lp + 1e-9) {
      const exec = this.executeTrade({ userId, marketId, currency: cur, action: 'BUY', side, amount: amt });
      return {
        filledImmediately: true,
        order: null,
        ...exec
      };
    }

    const now = Date.now();
    const balCol = cur === 'SOV' ? 'sov_balance' : 'usdt_balance';
    const q = quoteLimit({ side, amount: amt, limitPrice: lp, currentPrice: curPrice });

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const user = this.db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
      if (!user) throw new Error('User not found');
      if (user[balCol] + 1e-9 < amt) {
        throw new Error(`Insufficient ${cur} balance (available: ${user[balCol].toFixed(2)} ${cur})`);
      }

      this.db.prepare(`UPDATE users SET ${balCol} = ${balCol} - ? WHERE id = ?`).run(amt, userId);

      const id = `lmt_${crypto.randomBytes(6).toString('hex')}`;
      this.db.prepare(`
        INSERT INTO limit_orders (id, user_id, market_id, currency, side, limit_price, amount, fee, expected_payout, status, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'OPEN', ?)
      `).run(id, userId, marketId, cur, side, lp, amt, q.fee, q.potentialPayout, now);

      this.db.exec('COMMIT');

      return {
        filledImmediately: false,
        order: this.db.prepare('SELECT * FROM limit_orders WHERE id = ?').get(id),
        quote: q,
        user: this._formatUser(this.db.prepare('SELECT * FROM users WHERE id = ?').get(userId)),
        market: this.getMarketDetail(marketId, userId)
      };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  cancelLimitOrder({ userId, orderId }) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const ord = this.db.prepare('SELECT * FROM limit_orders WHERE id = ?').get(orderId);
      if (!ord) throw new Error('Limit order not found');
      if (ord.user_id !== userId) throw new Error('Unauthorized to cancel this order');
      if (ord.status !== 'OPEN') throw new Error('Order is no longer open');

      const balCol = ord.currency === 'SOV' ? 'sov_balance' : 'usdt_balance';
      this.db.prepare("UPDATE limit_orders SET status = 'CANCELLED' WHERE id = ?").run(orderId);
      this.db.prepare(`UPDATE users SET ${balCol} = ${balCol} + ? WHERE id = ?`).run(ord.amount, userId);

      this.db.exec('COMMIT');
      return {
        cancelled: true,
        refunded: ord.amount,
        currency: ord.currency,
        user: this._formatUser(this.db.prepare('SELECT * FROM users WHERE id = ?').get(userId)),
        market: this.getMarketDetail(ord.market_id, userId)
      };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  resolveMarket({ marketId, outcome }) {
    if (!['YES', 'NO', 'VOID'].includes(outcome)) {
      throw new Error('Outcome must be YES, NO, or VOID');
    }
    const now = Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const market = this.db.prepare('SELECT * FROM markets WHERE id = ?').get(marketId);
      if (!market) throw new Error('Market not found');
      if (market.status !== 'OPEN') throw new Error('Market already resolved');

      const status = outcome === 'VOID' ? 'VOID' : 'RESOLVED';
      this.db.prepare('UPDATE markets SET status = ?, outcome = ?, resolved_at = ? WHERE id = ?')
        .run(status, outcome, now, marketId);

      // Automatically refund any unfilled OPEN limit orders on this market
      const openLimits = this.db.prepare("SELECT * FROM limit_orders WHERE market_id = ? AND status = 'OPEN'").all(marketId);
      const expiredLimitOrders = [];
      for (const ord of openLimits) {
        const balCol = ord.currency === 'SOV' ? 'sov_balance' : 'usdt_balance';
        this.db.prepare(`UPDATE users SET ${balCol} = ${balCol} + ? WHERE id = ?`).run(ord.amount, ord.user_id);
        this.db.prepare("UPDATE limit_orders SET status = 'EXPIRED' WHERE id = ?").run(ord.id);
        expiredLimitOrders.push({ orderId: ord.id, userId: ord.user_id, currency: ord.currency, amount: ord.amount });
      }

      // Automatically settle all open positions so payouts credit immediately
      const positions = this.db.prepare('SELECT * FROM positions WHERE market_id = ? AND shares >= 0.01 AND claimed = 0').all(marketId);
      let settledCount = 0;
      let totalPayoutSov = 0;
      let totalPayoutUsdt = 0;
      const affectedUsers = [];

      for (const pos of positions) {
        const balCol = pos.currency === 'SOV' ? 'sov_balance' : 'usdt_balance';
        const pnlCol = pos.currency === 'SOV' ? 'total_profit_sov' : 'total_profit_usdt';
        let payout = 0;
        let isWin = 0;

        if (outcome === 'VOID') {
          payout = pos.cost_basis; // full refund on VOID
        } else if (pos.side === outcome) {
          payout = pos.shares; // 1.00 unit per winning share
          isWin = 1;
        }

        const pnl = outcome === 'VOID' ? 0 : (payout - pos.cost_basis);
        this.db.prepare(`UPDATE users SET ${balCol} = ${balCol} + ?, ${pnlCol} = ${pnlCol} + ?, wins_count = wins_count + ? WHERE id = ?`)
          .run(payout, pnl, isWin, pos.user_id);
        this.db.prepare('UPDATE positions SET claimed = 1, updated_at = ? WHERE id = ?').run(now, pos.id);

        if (pos.currency === 'SOV') totalPayoutSov += payout;
        else totalPayoutUsdt += payout;
        settledCount++;
        affectedUsers.push({
          userId: pos.user_id,
          currency: pos.currency,
          side: pos.side,
          payout,
          pnl,
          isWin: Boolean(isWin)
        });
      }

      if (outcome !== 'VOID') {
        const finalProb = outcome === 'YES' ? 1 : 0;
        this.db.prepare('INSERT INTO price_history (market_id, currency, yes_prob, volume, ts) VALUES (?, ?, ?, ?, ?)').run(marketId, 'SOV', finalProb, market.volume_sov, now);
        this.db.prepare('INSERT INTO price_history (market_id, currency, yes_prob, volume, ts) VALUES (?, ?, ?, ?, ?)').run(marketId, 'USDT', finalProb, market.volume_usdt, now);
      }

      this.db.exec('COMMIT');
      return {
        market: this.getMarketDetail(marketId),
        settledCount,
        totalPayoutSov,
        totalPayoutUsdt,
        affectedUsers,
        expiredLimitOrders
      };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  getPortfolio(userId) {
    const user = this.db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
    if (!user) throw new Error('User not found');

    const rows = this.db.prepare(`
      SELECT p.*, m.title, m.title_vi, m.status, m.outcome, m.closes_at, m.allow_cash_out,
             m.b_sov, m.q_yes_sov, m.q_no_sov, m.b_usdt, m.q_yes_usdt, m.q_no_usdt
      FROM positions p
      JOIN markets m ON m.id = p.market_id
      WHERE p.user_id = ? AND p.shares >= 0.01
      ORDER BY p.updated_at DESC
    `).all(userId);

    const positions = rows.map((r) => {
      const pool = this._poolOf(r, r.currency);
      const prices = lmsrPrices(pool.qYes, pool.qNo, pool.b);
      let markPrice = r.side === 'YES' ? prices.yes : prices.no;
      let cashOutValue = 0;
      if (r.status === 'OPEN') {
        try {
          cashOutValue = quoteSell({ qYes: pool.qYes, qNo: pool.qNo, b: pool.b, side: r.side, shares: r.shares }).netReturn;
        } catch {
          cashOutValue = r.shares * markPrice;
        }
      } else if (r.status === 'RESOLVED') {
        markPrice = r.outcome === r.side ? 1 : 0;
        cashOutValue = r.shares * markPrice;
      } else {
        cashOutValue = r.cost_basis;
      }
      const markValue = r.shares * markPrice;
      const avgEntry = r.shares > 0 ? r.cost_basis / r.shares : 0;
      const unrealizedPnl = cashOutValue - r.cost_basis;
      return {
        id: r.id,
        marketId: r.market_id,
        title: r.title,
        titleVi: r.title_vi,
        status: r.status,
        outcome: r.outcome,
        currency: r.currency,
        side: r.side,
        shares: r.shares,
        costBasis: r.cost_basis,
        potentialPayout: r.shares,
        multiplier: r.cost_basis > 0 ? r.shares / r.cost_basis : 0,
        avgEntry,
        markPrice,
        markValue,
        cashOutValue,
        unrealizedPnl,
        allowCashOut: r.allow_cash_out !== 0,
        closesAt: r.closes_at,
        claimed: Boolean(r.claimed)
      };
    });

    const limitOrders = this.db.prepare(`
      SELECT l.*, m.title, m.title_vi
      FROM limit_orders l
      JOIN markets m ON m.id = l.market_id
      WHERE l.user_id = ? AND l.status = 'OPEN'
      ORDER BY l.created_at DESC
    `).all(userId);

    const trades = this.db.prepare(`
      SELECT t.*, m.title, m.title_vi FROM trades t
      JOIN markets m ON m.id = t.market_id
      WHERE t.user_id = ?
      ORDER BY t.created_at DESC LIMIT 40
    `).all(userId);

    const transfers = this.db.prepare(
      'SELECT * FROM usdt_transfers WHERE user_id = ? ORDER BY created_at DESC LIMIT 30'
    ).all(userId);

    return {
      user: this._formatUser(user),
      positions,
      limitOrders,
      trades,
      transfers
    };
  }

  createUsdtTransfer({ userId, direction, network, amount, address, txHash = '', note = '' }) {
    if (direction !== 'DEPOSIT' && direction !== 'WITHDRAW') {
      throw new Error('Direction must be DEPOSIT or WITHDRAW');
    }
    const amt = Number(amount);
    if (!(amt >= 1)) throw new Error('Minimum USDT transfer is 1 USDT');
    const cleanAddr = String(address || '').trim();
    if (cleanAddr.length < 16) throw new Error('Please provide a valid wallet address');

    const now = Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const user = this.db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
      if (!user) throw new Error('User not found');

      if (direction === 'WITHDRAW') {
        if (user.usdt_balance + 1e-9 < amt) {
          throw new Error(`Insufficient USDT balance (available: ${user.usdt_balance.toFixed(2)} USDT)`);
        }
        // Hold funds immediately until admin/relayer confirms or rejects
        this.db.prepare('UPDATE users SET usdt_balance = usdt_balance - ? WHERE id = ?').run(amt, userId);
      }

      const id = `txu_${crypto.randomBytes(6).toString('hex')}`;
      this.db.prepare(`
        INSERT INTO usdt_transfers (id, user_id, direction, network, amount, address, tx_hash, status, note, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, ?)
      `).run(id, userId, direction, network || 'amoy', amt, cleanAddr, String(txHash || '').trim(), String(note || '').slice(0, 200), now, now);

      this.db.exec('COMMIT');
      return {
        transfer: this.db.prepare('SELECT * FROM usdt_transfers WHERE id = ?').get(id),
        user: this._formatUser(this.db.prepare('SELECT * FROM users WHERE id = ?').get(userId))
      };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  reviewUsdtTransfer({ transferId, decision, txHash }) {
    if (decision !== 'CONFIRMED' && decision !== 'REJECTED') {
      throw new Error('Decision must be CONFIRMED or REJECTED');
    }
    const now = Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const tr = this.db.prepare('SELECT * FROM usdt_transfers WHERE id = ?').get(transferId);
      if (!tr) throw new Error('Transfer not found');
      if (tr.status !== 'PENDING') throw new Error('Transfer already processed');

      if (tr.direction === 'DEPOSIT' && decision === 'CONFIRMED') {
        this.db.prepare('UPDATE users SET usdt_balance = usdt_balance + ? WHERE id = ?').run(tr.amount, tr.user_id);
      } else if (tr.direction === 'WITHDRAW' && decision === 'REJECTED') {
        // Refund held funds
        this.db.prepare('UPDATE users SET usdt_balance = usdt_balance + ? WHERE id = ?').run(tr.amount, tr.user_id);
      }

      const finalHash = txHash && String(txHash).trim() ? String(txHash).trim() : tr.tx_hash;
      this.db.prepare('UPDATE usdt_transfers SET status = ?, tx_hash = ?, updated_at = ? WHERE id = ?')
        .run(decision, finalHash, now, transferId);

      this.db.exec('COMMIT');
      return {
        transfer: this.db.prepare('SELECT * FROM usdt_transfers WHERE id = ?').get(transferId),
        user: this._formatUser(this.db.prepare('SELECT * FROM users WHERE id = ?').get(tr.user_id))
      };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  listPendingTransfers() {
    return this.db.prepare(`
      SELECT t.*, u.handle FROM usdt_transfers t
      JOIN users u ON u.id = t.user_id
      ORDER BY CASE WHEN t.status = 'PENDING' THEN 0 ELSE 1 END, t.created_at DESC
      LIMIT 60
    `).all();
  }

  addComment({ marketId, userId, body, sideBadge = null }) {
    const text = String(body || '').trim();
    if (text.length < 2 || text.length > 500) {
      throw new Error('Comment must be between 2 and 500 characters');
    }
    const mkt = this.db.prepare('SELECT id FROM markets WHERE id = ?').get(marketId);
    if (!mkt) throw new Error('Market not found');
    const id = `cmt_${crypto.randomBytes(5).toString('hex')}`;
    const now = Date.now();
    this.db.prepare('INSERT INTO comments (id, market_id, user_id, side_badge, body, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, marketId, userId, sideBadge === 'YES' || sideBadge === 'NO' ? sideBadge : null, text, now);

    return this.db.prepare(`
      SELECT c.*, u.handle FROM comments c JOIN users u ON u.id = c.user_id WHERE c.id = ?
    `).get(id);
  }

  getLeaderboard(currency = 'SOV') {
    const cur = this._normCurrency(currency);
    const col = cur === 'SOV' ? 'total_profit_sov' : 'total_profit_usdt';
    const volCol = cur === 'SOV' ? 'total_volume_sov' : 'total_volume_usdt';
    return this.db.prepare(`
      SELECT id, handle, wallet_address, ${col} AS profit, ${volCol} AS volume,
             trades_count, wins_count
      FROM users
      ORDER BY ${col} DESC, ${volCol} DESC
      LIMIT 20
    `).all();
  }

  getMarketSummary(marketId) {
    const row = this.db.prepare('SELECT * FROM markets WHERE id = ?').get(marketId);
    return row ? this._formatMarket(row, true) : null;
  }

  listAutoResolvableMarkets() {
    const rows = this.db.prepare(`
      SELECT * FROM markets
      WHERE status = 'OPEN' AND auto_resolve_config IS NOT NULL AND auto_resolve_config != ''
    `).all();
    return rows.map((row) => this._formatMarket(row, false));
  }

  listNewlyExpiredMarkets(now = Date.now()) {
    const rows = this.db.prepare(`
      SELECT * FROM markets
      WHERE status = 'OPEN' AND closes_at <= ? AND closed_notified = 0
    `).all(now);
    if (rows.length) {
      const mark = this.db.prepare('UPDATE markets SET closed_notified = 1 WHERE id = ?');
      for (const r of rows) mark.run(r.id);
    }
    return rows.map((row) => this._formatMarket(row, true));
  }

  getProtocolStats() {
    const m = this.db.prepare(`
      SELECT COUNT(*) AS totalMarkets,
             SUM(CASE WHEN status = 'OPEN' THEN 1 ELSE 0 END) AS openMarkets,
             COALESCE(SUM(volume_sov), 0) AS totalVolumeSov,
             COALESCE(SUM(volume_usdt), 0) AS totalVolumeUsdt
      FROM markets
    `).get();
    const u = this.db.prepare('SELECT COUNT(*) AS totalUsers FROM users').get();
    const t = this.db.prepare('SELECT COUNT(*) AS totalTrades FROM trades').get();
    return { ...m, ...u, ...t };
  }

  _normCurrency(cur) {
    const c = String(cur || 'SOV').toUpperCase();
    if (c !== 'SOV' && c !== 'USDT') throw new Error('Currency must be SOV or USDT');
    return c;
  }

  _poolOf(row, cur) {
    return cur === 'SOV'
      ? { b: row.b_sov, qYes: row.q_yes_sov, qNo: row.q_no_sov }
      : { b: row.b_usdt, qYes: row.q_yes_usdt, qNo: row.q_no_usdt };
  }

  _formatUser(u) {
    return {
      id: u.id,
      handle: u.handle,
      walletAddress: u.wallet_address,
      sovBalance: Number(u.sov_balance),
      usdtBalance: Number(u.usdt_balance),
      totalProfitSov: Number(u.total_profit_sov),
      totalProfitUsdt: Number(u.total_profit_usdt),
      totalVolumeSov: Number(u.total_volume_sov),
      totalVolumeUsdt: Number(u.total_volume_usdt),
      tradesCount: u.trades_count,
      winsCount: u.wins_count,
      lastFaucetAt: u.last_faucet_at
    };
  }

  _parseAutoResolve(raw) {
    if (!raw) return null;
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  _formatMarket(row, withSparkline = false) {
    const pSov = lmsrPrices(row.q_yes_sov, row.q_no_sov, row.b_sov);
    const pUsdt = lmsrPrices(row.q_yes_usdt, row.q_no_usdt, row.b_usdt);
    const now = Date.now();
    const out = {
      id: row.id,
      slug: row.slug,
      title: row.title,
      titleVi: row.title_vi,
      category: row.category,
      description: row.description,
      descriptionVi: row.description_vi,
      resolutionSource: row.resolution_source,
      closesAt: row.closes_at,
      featured: Boolean(row.featured),
      status: row.status,
      outcome: row.outcome,
      resolvedAt: row.resolved_at,
      tradersCount: row.traders_count,
      allowCashOut: row.allow_cash_out !== 0,
      autoResolve: this._parseAutoResolve(row.auto_resolve_config),
      isTradingClosed: row.status !== 'OPEN' || row.closes_at <= now,
      pools: {
        SOV: {
          yesProb: row.status === 'RESOLVED' ? (row.outcome === 'YES' ? 1 : 0) : pSov.yes,
          noProb: row.status === 'RESOLVED' ? (row.outcome === 'NO' ? 1 : 0) : pSov.no,
          liquidity: row.b_sov,
          volume: row.volume_sov
        },
        USDT: {
          yesProb: row.status === 'RESOLVED' ? (row.outcome === 'YES' ? 1 : 0) : pUsdt.yes,
          noProb: row.status === 'RESOLVED' ? (row.outcome === 'NO' ? 1 : 0) : pUsdt.no,
          liquidity: row.b_usdt,
          volume: row.volume_usdt
        }
      }
    };
    if (withSparkline) {
      const pts = this.db.prepare(
        'SELECT yes_prob AS p FROM price_history WHERE market_id = ? AND currency = ? ORDER BY ts DESC LIMIT 16'
      ).all(row.id, 'SOV').reverse().map((r) => r.p);
      out.sparkline = pts;
    }
    return out;
  }
}
