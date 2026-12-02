// stocks-race-24h bot: core-hold with small momentum rotations.
//
// Protocol: agent-fun/bars-replay/v1. The harness sends hello once, then one batch per
// minute; each batch carries that minute's bar for every symbol (NVDAX, QQQX, SPYX,
// TSLAX), the fills of the previous reply's orders, and the account. This bot answers
// every batch with exactly one reply of orders, decided on that batch's closes and
// filled at the next bar's open. Long only, $1,000 paper USDC, no leverage.
//
// Why this shape: on one-minute bars these pools move a few bps a minute, while a
// round trip costs ~42 bps in fees, slippage and impact. Active signal-chasing pays
// that toll over and over; the money is in being invested through the day's drift and
// trading only in small slices around it. Deterministic throughout (floats only on
// + - * /, so two runs on the same bars produce the same orders):
//   - Core: on batch 5, buy every symbol once with ~23% of equity each (about $230
//     per symbol at the start), capped by the weight cap room and the reply's cash.
//   - Rotations: every 90 bars from batch 95, rank symbols by trailing 90-bar return.
//     Sell 5% of the worst held symbol's quantity when its return is negative, and
//     buy a $12 slice of the best symbol when its return is positive. Small slices
//     keep the toll tiny while the fills add up past the 20-trade guardrail.
//   - Core protection: sell a whole position when its trailing 240-bar return is
//     below -2% and its close is under its EMA(240) (a genuine downtrend, not noise),
//     or when it is worth 4% over its cost (bank a strong day). Each symbol's core
//     is sold at most once this way; rotations may still trade it afterwards.
//   - No new buys in the last 40 bars (seq >= 1400 of the 1,440-bar windows); the
//     harness flattens whatever is held at the end.
//   - Every order caps slippage at 100 bps past the close it was decided on.

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const CORE_SEQ = 5;
const CORE_BPS = 2300n;
const ROTATE_EVERY = 90;
const ROTATE_FIRST = 95;
const ROTATE_BARS = 90;
const ROTATE_BUY = 12_000_000n;
const ROTATE_SELL_DIV = 20n;
const TREND_BARS = 240;
const TREND_EXIT_RETURN = -0.02;
const TAKE_PROFIT = 1.04;
const NO_BUY_FROM_SEQ = 1400;
const MAX_SLIPPAGE_BPS = 100;

interface Series {
  closes: number[];
  emaSlow: number | null;
  emaWarm: number[];
  coreSold: boolean;
}

const series = new Map<string, Series>();
let coreBought = false;

function seriesFor(symbol: string): Series {
  let s = series.get(symbol);
  if (s === undefined) {
    s = { closes: [], emaSlow: null, emaWarm: [], coreSold: false };
    series.set(symbol, s);
  }
  return s;
}

function trailingReturn(s: Series, bars: number): number | null {
  if (s.closes.length <= bars) return null;
  const past = s.closes[s.closes.length - 1 - bars]!;
  const now = s.closes[s.closes.length - 1]!;
  return past > 0 ? now / past - 1 : null;
}

await runBars({
  onBatch(state: BarsState, batch) {
    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      const s = seriesFor(bar.symbol);
      const c = Number(bar.c);
      s.closes.push(c);
      if (s.emaSlow !== null) {
        s.emaSlow += (2 / (TREND_BARS + 1)) * (c - s.emaSlow);
      } else {
        s.emaWarm.push(c);
        if (s.emaWarm.length === TREND_BARS) s.emaSlow = s.emaWarm.reduce((a, x) => a + x, 0) / TREND_BARS;
      }
      fresh.add(bar.symbol);
    }
    if (state.warmingUp) return [];
    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const orders: (SellInput | BuyInput)[] = [];

    if (!coreBought && batch.seq >= CORE_SEQ) {
      coreBought = true;
      let cash = state.cash;
      for (const { symbol } of state.hello.symbols) {
        if (orders.length >= caps.max_orders_per_bar) break;
        if (!fresh.has(symbol) || state.close(symbol) === null) continue;
        let slice = (state.equity * CORE_BPS) / 10000n;
        const weightRoom = state.weightRoom(symbol);
        if (weightRoom < slice) slice = weightRoom;
        if (cash < slice) slice = cash;
        if (slice < minNotional) continue;
        orders.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
        cash -= slice;
      }
      return orders;
    }

    for (const { symbol } of state.hello.symbols) {
      if (orders.length >= caps.max_orders_per_bar) break;
      if (!fresh.has(symbol)) continue;
      const held = state.positions.get(symbol);
      if (held === undefined) continue;
      const s = series.get(symbol)!;
      if (s.coreSold) continue;
      const value = Number(state.value(symbol, held.qty));
      const cost = Number(held.cost);
      const ret = trailingReturn(s, TREND_BARS);
      const close = s.closes[s.closes.length - 1]!;
      const downtrend = ret !== null && ret < TREND_EXIT_RETURN && s.emaSlow !== null && close < s.emaSlow;
      const takeProfit = cost > 0 && value >= cost * TAKE_PROFIT;
      if (downtrend || takeProfit) {
        orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        s.coreSold = true;
      }
    }

    if (batch.seq >= ROTATE_FIRST && (batch.seq - ROTATE_FIRST) % ROTATE_EVERY === 0 && batch.seq < NO_BUY_FROM_SEQ) {
      const ranked: { symbol: string; ret: number }[] = [];
      for (const { symbol } of state.hello.symbols) {
        if (!fresh.has(symbol)) continue;
        const ret = trailingReturn(series.get(symbol)!, ROTATE_BARS);
        if (ret !== null) ranked.push({ symbol, ret });
      }
      ranked.sort((a, b) => b.ret - a.ret);
      const best = ranked[0];
      const worst = ranked[ranked.length - 1];
      if (worst !== undefined && worst.ret < 0 && orders.length < caps.max_orders_per_bar) {
        const held = state.positions.get(worst.symbol);
        if (held !== undefined && held.qty > ROTATE_SELL_DIV) {
          const qty = held.qty / ROTATE_SELL_DIV;
          if (state.value(worst.symbol, qty) >= minNotional) {
            orders.push({ side: 'sell', symbol: worst.symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          }
        }
      }
      if (best !== undefined && best.ret > 0 && orders.length < caps.max_orders_per_bar) {
        let slice = ROTATE_BUY;
        const weightRoom = state.weightRoom(best.symbol);
        if (weightRoom < slice) slice = weightRoom;
        if (state.cash < slice) slice = state.cash;
        if (slice >= minNotional) {
          orders.push({ side: 'buy', symbol: best.symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
    }
    return orders;
  },
});
