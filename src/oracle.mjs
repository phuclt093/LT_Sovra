/**
 * SOVRA Auto-Oracle Engine (Zero-dependency Node 22 ESM)
 * Fetches live spot prices from Binance public endpoints and automatically
 * settles markets configured with price-based Auto-Oracle rules,
 * while also broadcasting newly expired markets when their betting window closes.
 */

const BINANCE_ENDPOINTS = [
  'https://api.binance.com/api/v3/ticker/price',
  'https://data-api.binance.vision/api/v3/ticker/price'
];

export async function fetchBinancePrice(symbol) {
  const sym = String(symbol || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!sym) throw new Error('Invalid Binance symbol');

  let lastErr = null;
  for (const base of BINANCE_ENDPOINTS) {
    try {
      const res = await fetch(`${base}?symbol=${encodeURIComponent(sym)}`, {
        signal: AbortSignal.timeout(4500),
        headers: { Accept: 'application/json' }
      });
      if (!res.ok) {
        lastErr = new Error(`Binance HTTP ${res.status}`);
        continue;
      }
      const data = await res.json();
      const price = Number(data?.price);
      if (Number.isFinite(price) && price > 0) return price;
      lastErr = new Error(`Invalid price payload for ${sym}`);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error(`Unable to fetch price for ${sym}`);
}

export function evaluateAutoResolveRule(rule, price, now, closesAt) {
  if (!rule || !(Number.isFinite(price) && price > 0)) {
    return { shouldResolve: false };
  }
  const cmp = rule.comparator === 'LTE' ? 'LTE' : 'GTE';
  const opLabel = cmp === 'LTE' ? '<=' : '>=';
  const hit = cmp === 'LTE' ? price <= rule.targetPrice : price >= rule.targetPrice;
  const expired = now >= closesAt;

  if (rule.mode === 'AT_CLOSE') {
    if (!expired) return { shouldResolve: false };
    return {
      shouldResolve: true,
      outcome: hit ? 'YES' : 'NO',
      reason: `At close ${rule.symbol} = $${price.toLocaleString('en-US')} (target ${opLabel} $${rule.targetPrice.toLocaleString('en-US')})`
    };
  }

  // Default: TOUCH mode (resolves YES immediately when target is touched, or NO after expiry)
  if (hit) {
    return {
      shouldResolve: true,
      outcome: 'YES',
      reason: `${rule.symbol} reached $${price.toLocaleString('en-US')} (target ${opLabel} $${rule.targetPrice.toLocaleString('en-US')})`
    };
  }
  if (expired) {
    return {
      shouldResolve: true,
      outcome: 'NO',
      reason: `Market expired with ${rule.symbol} at $${price.toLocaleString('en-US')} (never met ${opLabel} $${rule.targetPrice.toLocaleString('en-US')})`
    };
  }
  return { shouldResolve: false };
}

export async function runOracleCycle({
  store,
  priceFetcher = fetchBinancePrice,
  onMarketResolved = null,
  onMarketClosed = null,
  now = Date.now()
}) {
  const autoMarkets = store.listAutoResolvableMarkets();
  const prices = {};
  const errors = {};
  const resolved = [];

  // Deduplicate symbols so we fetch each symbol at most once per cycle
  const symbols = [...new Set(autoMarkets.map((m) => m.autoResolve?.symbol).filter(Boolean))];
  for (const sym of symbols) {
    try {
      prices[sym] = await priceFetcher(sym);
    } catch (err) {
      errors[sym] = err?.message || 'Price fetch failed';
    }
  }

  for (const mkt of autoMarkets) {
    const rule = mkt.autoResolve;
    if (!rule || !rule.symbol) continue;
    const price = prices[rule.symbol];
    if (!(Number.isFinite(price) && price > 0)) continue;

    const decision = evaluateAutoResolveRule(rule, price, now, mkt.closesAt);
    if (decision.shouldResolve) {
      try {
        const result = store.resolveMarket({ marketId: mkt.id, outcome: decision.outcome });
        const item = {
          marketId: mkt.id,
          symbol: rule.symbol,
          price,
          outcome: decision.outcome,
          reason: decision.reason,
          settledCount: result.settledCount
        };
        resolved.push(item);
        if (onMarketResolved) {
          onMarketResolved(result, { autoResolved: true, reason: decision.reason, price, symbol: rule.symbol });
        }
      } catch {
        // Already resolved concurrently; ignore
      }
    }
  }

  // Notify any remaining manual markets whose betting window just expired
  const newlyClosed = store.listNewlyExpiredMarkets(now);
  for (const mkt of newlyClosed) {
    if (onMarketClosed) onMarketClosed(mkt);
  }

  return {
    checked: autoMarkets.length,
    resolved,
    closed: newlyClosed.map((m) => m.id),
    prices,
    errors,
    checkedAt: now
  };
}
