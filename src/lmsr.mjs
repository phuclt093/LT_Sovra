/**
 * SOVRA LMSR (Logarithmic Market Scoring Rule) Automated Market Maker Engine
 * Uses numerically stable log-sum-exp formulation to prevent overflow at any stake size.
 */

export const DEFAULT_FEE_BPS = 50; // 0.50% transparent protocol fee

function logSumExp2(a, b) {
  const m = Math.max(a, b);
  return m + Math.log(Math.exp(a - m) + Math.exp(b - m));
}

function softplus(x) {
  if (x > 35) return x;
  if (x < -35) return Math.exp(x);
  return Math.log1p(Math.exp(x));
}

/**
 * LMSR Cost function C(qYes, qNo) = b * ln(exp(qYes/b) + exp(qNo/b))
 */
export function lmsrCost(qYes, qNo, b) {
  if (!(b > 0)) throw new Error('Liquidity parameter b must be positive');
  return b * logSumExp2(qYes / b, qNo / b);
}

/**
 * Instantaneous probabilities (prices in [0, 1]) for YES and NO shares.
 */
export function lmsrPrices(qYes, qNo, b) {
  if (!(b > 0)) throw new Error('Liquidity parameter b must be positive');
  const diff = (qNo - qYes) / b;
  let yes;
  if (diff > 40) {
    yes = Math.exp(-diff);
  } else if (diff < -40) {
    yes = 1 - Math.exp(diff);
  } else {
    yes = 1 / (1 + Math.exp(diff));
  }
  yes = Math.min(0.995, Math.max(0.005, yes));
  return { yes, no: 1 - yes };
}

/**
 * Exact closed-form shares received when spending `netSpend` into LMSR on `side` ('YES' | 'NO').
 */
export function sharesForCost(qYes, qNo, b, side, netSpend) {
  if (!(netSpend > 0)) return 0;
  const qTarget = side === 'YES' ? qYes : qNo;
  const qOther = side === 'YES' ? qNo : qYes;
  const u = netSpend / b;
  const d = (qOther - qTarget) / b;

  // deltaQ / b = u + ln(1 + (1 - exp(-u)) * exp(d))
  const oneMinusExpNegU = -Math.expm1(-u);
  if (oneMinusExpNegU <= 0) return 0;
  const r = Math.log(oneMinusExpNegU) + d;
  const deltaQ = b * (u + softplus(r));
  return Math.max(0, deltaQ);
}

/**
 * Quote buying shares with a given gross `amount` (fee deducted before pool entry).
 */
export function quoteBuy({ qYes, qNo, b, side, amount, feeBps = DEFAULT_FEE_BPS }) {
  if (side !== 'YES' && side !== 'NO') throw new Error('Invalid side');
  if (!(amount > 0)) throw new Error('Amount must be positive');

  const fee = amount * (feeBps / 10000);
  const netSpend = amount - fee;
  const priceBefore = lmsrPrices(qYes, qNo, b);
  const shares = sharesForCost(qYes, qNo, b, side, netSpend);

  const newQYes = side === 'YES' ? qYes + shares : qYes;
  const newQNo = side === 'NO' ? qNo + shares : qNo;
  const priceAfter = lmsrPrices(newQYes, newQNo, b);

  const avgPrice = shares > 0 ? amount / shares : priceBefore[side.toLowerCase()];
  const potentialPayout = shares; // Each winning share pays 1.00 unit (SOV or USDT)
  const potentialProfit = Math.max(0, potentialPayout - amount);
  const multiplier = amount > 0 ? potentialPayout / amount : 0;
  const roiPct = amount > 0 ? (potentialProfit / amount) * 100 : 0;
  const sideKey = side.toLowerCase();
  const priceImpactPct = (priceAfter[sideKey] - priceBefore[sideKey]) * 100;

  return {
    action: 'BUY',
    orderType: 'MARKET',
    side,
    amount,
    fee,
    netSpend,
    shares,
    avgPrice,
    priceBefore,
    priceAfter,
    newQYes,
    newQNo,
    potentialPayout,
    potentialProfit,
    multiplier,
    roiPct,
    priceImpactPct
  };
}

/**
 * Quote a LIMIT buy order at target `limitPrice` in [0.02, 0.98].
 * If currentPrice <= limitPrice, caller knows it can execute immediately as a Market order.
 */
export function quoteLimit({ side, amount, limitPrice, currentPrice, feeBps = DEFAULT_FEE_BPS }) {
  if (side !== 'YES' && side !== 'NO') throw new Error('Invalid side');
  if (!(amount > 0)) throw new Error('Amount must be positive');
  const lp = Number(limitPrice);
  if (!(lp >= 0.02 && lp <= 0.98)) throw new Error('Limit price must be between 2¢ and 98¢');

  const fee = amount * (feeBps / 10000);
  const netSpend = amount - fee;
  const effectivePrice = currentPrice && currentPrice <= lp ? currentPrice : lp;
  const shares = netSpend / lp;
  const potentialPayout = shares;
  const potentialProfit = Math.max(0, potentialPayout - amount);
  const multiplier = amount > 0 ? potentialPayout / amount : 0;
  const roiPct = amount > 0 ? (potentialProfit / amount) * 100 : 0;

  return {
    action: 'BUY',
    orderType: 'LIMIT',
    side,
    amount,
    fee,
    netSpend,
    limitPrice: lp,
    currentPrice: currentPrice ?? lp,
    effectivePrice,
    willFillImmediately: Boolean(currentPrice && currentPrice <= lp + 1e-9),
    shares,
    avgPrice: lp,
    potentialPayout,
    potentialProfit,
    multiplier,
    roiPct,
    priceImpactPct: 0
  };
}

/**
 * Quote selling `shares` back into the LMSR pool.
 */
export function quoteSell({ qYes, qNo, b, side, shares, feeBps = DEFAULT_FEE_BPS }) {
  if (side !== 'YES' && side !== 'NO') throw new Error('Invalid side');
  if (!(shares > 0)) throw new Error('Shares must be positive');

  const priceBefore = lmsrPrices(qYes, qNo, b);
  const newQYes = side === 'YES' ? qYes - shares : qYes;
  const newQNo = side === 'NO' ? qNo - shares : qNo;

  const grossReturn = Math.max(0, lmsrCost(qYes, qNo, b) - lmsrCost(newQYes, newQNo, b));
  const fee = grossReturn * (feeBps / 10000);
  const netReturn = Math.max(0, grossReturn - fee);
  const priceAfter = lmsrPrices(newQYes, newQNo, b);

  const avgPrice = shares > 0 ? netReturn / shares : priceBefore[side.toLowerCase()];
  const sideKey = side.toLowerCase();
  const priceImpactPct = (priceAfter[sideKey] - priceBefore[sideKey]) * 100;

  return {
    action: 'SELL',
    side,
    shares,
    grossReturn,
    fee,
    netReturn,
    avgPrice,
    priceBefore,
    priceAfter,
    newQYes,
    newQNo,
    priceImpactPct
  };
}

/**
 * Seed initial qYes/qNo for a desired starting YES probability p0 in (0.02, 0.98).
 */
export function initialQuantities(p0, b) {
  const clamped = Math.min(0.98, Math.max(0.02, p0));
  const logit = Math.log(clamped / (1 - clamped));
  return {
    qYes: (b * logit) / 2,
    qNo: -(b * logit) / 2
  };
}
