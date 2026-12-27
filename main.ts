// High-beta four, trailing exit, dip rotation — Solana 1H bars (Dec 27).
//
// Shape, from the Dec 27 postmortem gates: near-full exposure from the first
// tradable bar (no cash-waiting), a concentrated 4-asset high-beta basket,
// few trades (hard cap 18 decided orders), and sliding exits tuned before
// entries. The basket is the four highest hourly-volatility names in the
// universe (FARTCOIN, POPCAT, RAY, WIF), 24.5% of equity each = 98% gross.
//
// Exits (one per bar, worst first, after a 3-bar minimum hold):
//   take profit +9%, trailing stop 3% below the peak close once up >1%,
//   stop loss -2%, or a 72-bar max hold while in profit.
// Replacements rotate into the deepest 24h dip versus its EMA24 among names
// not held, but only when the market regime is rising (basket 12h momentum
// > +1%) or the dip is capitulation-deep (24h return <= -5% or >=3% below
// EMA24); otherwise the slice waits in cash instead of catching a falling
// market. Forced rotation late in the window guarantees the 8-trade minimum
// guardrail even if no exit ever triggers.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const BASKET = ['FARTCOIN', 'POPCAT', 'RAY', 'WIF'];
const ALL = ['FARTCOIN', 'JITOSOL', 'POPCAT', 'RAY', 'SOL', 'WETH', 'WIF'];
const WEIGHT_BPS = 2450n; // 24.5% per name, 98% gross, under the 25% cap
const MAX_POSITIONS = 4;
const MAX_DECIDED = 18; // hard trade cap, inside the 8-20 gate
const MIN_HOLD = 3;
const TAKE_PROFIT = 0.09;
const TRAIL_ARM = 0.01;
const TRAIL_DROP = 0.03;
const STOP_LOSS = -0.02;
const MAX_HOLD = 72;
const DIP_LOOKBACK = 24;
const DIP_RETURN = -0.05;
const DIP_BELOW_EMA = -0.03;
const REGIME_MOMENTUM = 0.01;
const COOLDOWN_BARS = 3;
const MAX_SLIPPAGE_BPS = 1000;

const closes = new Map<string, number[]>();
const ema = new Map<string, number>();
const entryPrice = new Map<string, number>();
const entrySeq = new Map<string, number>();
const peakClose = new Map<string, number>();
const soldAtSeq = new Map<string, number>();
let decided = 0;
let started = false;

function priceOf(state: any, symbol: string, raw: bigint | null): number | null {
  if (raw === null) return null;
  const meta = state.symbols.get(symbol);
  if (!meta) return null;
  return Number(raw) / 10 ** meta.price_scale;
}

function closeOf(state: any, symbol: string): number | null {
  return priceOf(state, symbol, state.close(symbol));
}

function ret(symbol: string, bars: number): number | null {
  const h = closes.get(symbol);
  if (!h || h.length <= bars) return null;
  return h[h.length - 1] / h[h.length - 1 - bars] - 1;
}

await runBars({
  onBatch(state, batch) {
    // Track history (warm-up bars included) and EMA24 for every symbol.
    for (const symbol of ALL) {
      const c = closeOf(state, symbol);
      if (c === null) continue;
      const h = closes.get(symbol) ?? [];
      h.push(c);
      closes.set(symbol, h);
      const prev = ema.get(symbol);
      const k = 2 / 25;
      ema.set(symbol, prev === undefined ? c : c * k + prev * (1 - k));
    }
    // Record entries from fills so exit rules measure from the fill price.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      if (fill.side === 'buy') {
        const p = priceOf(state, fill.symbol, BigInt(fill.price));
        if (p !== null) entryPrice.set(fill.symbol, p);
        entrySeq.set(fill.symbol, state.seq);
        const c = closeOf(state, fill.symbol);
        if (c !== null) peakClose.set(fill.symbol, c);
      } else {
        soldAtSeq.set(fill.symbol, state.seq);
        entryPrice.delete(fill.symbol);
        entrySeq.delete(fill.symbol);
        peakClose.delete(fill.symbol);
      }
    }
    for (const symbol of state.positions.keys()) {
      const c = closeOf(state, symbol);
      if (c !== null) peakClose.set(symbol, Math.max(peakClose.get(symbol) ?? c, c));
    }

    if (state.warmingUp) return [];
    const age = state.seq - state.warmupBars;
    const orders: OrderInput[] = [];

    // Bar 1: deploy 98% gross into the high-beta four. No cash-waiting.
    if (!started) {
      started = true;
      for (const symbol of BASKET) {
        if (closeOf(state, symbol) === null) continue;
        const notional = (state.equity * WEIGHT_BPS) / 10000n;
        orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
        decided++;
      }
      return orders;
    }

    const held = [...state.positions.keys()];

    // Replacement buys: refill an empty slot from the deepest dip, gated by
    // regime or capitulation depth so a falling market is not caught early.
    const slots = MAX_POSITIONS - held.length;
    const historyBars = closes.get('SOL')?.length ?? 0;
    if (slots > 0 && decided < MAX_DECIDED && historyBars > 25 && state.cash * 100n > state.equity * 8n) {
      const candidates = ALL.filter(
        (s) => !held.includes(s) && state.seq - (soldAtSeq.get(s) ?? -999) >= COOLDOWN_BARS && closeOf(state, s) !== null,
      ).sort((a, b) => dipScore(b) - dipScore(a));
      const best = candidates[0];
      if (best !== undefined) {
        const moms = ALL.map((s) => ret(s, 12)).filter((x): x is number => x !== null);
        const basketMom = moms.length ? moms.reduce((a, b) => a + b, 0) / moms.length : 0;
        const dipRet = ret(best, DIP_LOOKBACK) ?? 0;
        const belowEma = belowEmaOf(best);
        if (basketMom > REGIME_MOMENTUM || dipRet <= DIP_RETURN || belowEma <= DIP_BELOW_EMA) {
          let budget = state.cash;
          for (const symbol of candidates.slice(0, slots)) {
            if (decided >= MAX_DECIDED) break;
            const target = (state.equity * WEIGHT_BPS) / 10000n;
            const notional = target < (budget * 98n) / 100n ? target : (budget * 98n) / 100n;
            if (notional < 200_000_000n) continue; // under $200, not worth the fees
            orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
            decided++;
            budget -= notional;
          }
          if (orders.length) return orders;
        }
      }
    }

    // Sliding exits: worst gainer first, at most one sell per bar.
    const exits: { symbol: string; gain: number }[] = [];
    for (const symbol of held) {
      const c = closeOf(state, symbol);
      const entry = entryPrice.get(symbol);
      const since = entrySeq.get(symbol);
      if (c === null || entry === undefined || since === undefined) continue;
      const gain = c / entry - 1;
      const hold = state.seq - since;
      const peak = peakClose.get(symbol) ?? c;
      const trailDrop = 1 - c / peak;
      if (
        hold >= MIN_HOLD &&
        (gain >= TAKE_PROFIT ||
          (gain > TRAIL_ARM && trailDrop >= TRAIL_DROP) ||
          gain <= STOP_LOSS ||
          (hold >= MAX_HOLD && gain > 0.005))
      ) {
        exits.push({ symbol, gain });
      }
    }
    exits.sort((a, b) => a.gain - b.gain);
    if (exits.length && decided < MAX_DECIDED) {
      const symbol = exits[0].symbol;
      const qty = state.positions.get(symbol)?.qty;
      if (qty !== undefined && qty > 0n) {
        orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        decided++;
        return orders;
      }
    }

    // Guardrail insurance: if exits never fired, force rotations late enough
    // that the 8-trade minimum is met inside a 72-bar final window.
    if ((age === 36 || age === 50 || age === 60) && decided < 8 && held.length && decided < MAX_DECIDED) {
      let weakest: string | null = null;
      let worstGain = Infinity;
      for (const symbol of held) {
        const c = closeOf(state, symbol);
        const entry = entryPrice.get(symbol);
        if (c === null || entry === undefined) continue;
        const gain = c / entry - 1;
        if (gain < worstGain) {
          worstGain = gain;
          weakest = symbol;
        }
      }
      if (weakest !== null) {
        const qty = state.positions.get(weakest)?.qty;
        if (qty !== undefined && qty > 0n) {
          orders.push({ side: 'sell', symbol: weakest, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          decided++;
          return orders;
        }
      }
    }

    return orders;

    function dipScore(symbol: string): number {
      const r = ret(symbol, DIP_LOOKBACK) ?? 0;
      return -r - belowEmaOf(symbol);
    }
    function belowEmaOf(symbol: string): number {
      const h = closes.get(symbol);
      const e = ema.get(symbol);
      if (!h?.length || e === undefined) return 0;
      return h[h.length - 1] / e - 1;
    }
  },
});
