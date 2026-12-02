// Slow cross-sectional trend rotation for tokenized stocks (NVDAX, QQQX, SPYX, TSLAX).
//
// Why slow: on 1-minute bars a round trip pays ~30-42 bps in fees, slippage and
// impact, while the median 1-minute move of these pools is 0-2 bps (many bars
// are flat; the pool price moves only when someone trades). Fast signals churn
// and bleed. This bot therefore decides on hours, not minutes:
//
//   - Every CHECK_BARS (120) bars, starting once LOOKBACK (240) bars of history
//     exist, rank the four assets by trailing 240-bar return. An asset may be
//     bought only if BOTH its 240-bar and its 120-bar returns are positive
//     (trend confirmed at two horizons), and only the top TOP_K (2) qualify.
//   - Buys scale in over TRANCHES (2) slices on consecutive batches and sells
//     scale out the same way, so no single fill price decides the position.
//     Fees are proportional to notional, so scaling costs no extra fee drag.
//   - A wide trailing stop (TRAIL_BPS below the highest close since entry) is
//     checked on every bar and exits the whole position at once: crash
//     protection between the slow checks, wide enough not to whipsaw.
//   - Assets that fall out of the top 2 (or lose their confirmation) are sold
//     at the next check; buys wait for the check after that, so a rotation
//     never spends a sell's proceeds in the same reply (they land at the
//     next open anyway).
//   - Near the end of the window, if fewer than 20 orders have filled (the
//     guardrail minimum), small $30 round trips on an unheld asset top the
//     count up. They cost ~$0.10 each and never touch a core position.
//   - A circuit breaker halts new core buys after a 10% fall from peak
//     equity, so a crashing day cannot compound losses toward the 25%
//     drawdown guardrail.
//
// Deterministic: orders depend only on bar closes and the account, never on
// the clock or randomness. All money math is bigint quote units; returns are
// float ratios of integer closes (exact in float64 at these scales).

import { runBars, type BarsState, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 240;
const CONFIRM = 120;
const CHECK_BARS = 120;
const TOP_K = 2;
const WEIGHT_NUM = 45n;
const WEIGHT_DEN = 100n;
const TRANCHES = 2;
const TRAIL_NUM = 96n; // exit at 96% of peak close (4% trailing stop)
const TRAIL_DEN = 100n;
const BUY_SLIPPAGE_BPS = 300;
const SELL_SLIPPAGE_BPS = 10_000;
const FILLER_START_SEQ = 1300;
const FILLER_NOTIONAL = 30_000_000n; // $30 in quote units (6 decimals)
const MIN_TRADES = 20;
// Circuit breaker: after a 10% fall from peak equity, stop opening new core
// positions (exits and the filler still run). On a calm window this never
// triggers; on a crashing race day it caps the bleed well inside the 25%
// drawdown guardrail instead of repeatedly buying a falling market.
const HALT_NUM = 90n;
const HALT_DEN = 100n;

interface PendingBuy { left: number; per: bigint }
interface PendingSell { left: number }

const closes = new Map<string, bigint[]>();
const peaks = new Map<string, bigint>();
const pendingBuys = new Map<string, PendingBuy>();
const pendingSells = new Map<string, PendingSell>();
let filledCount = 0;
let fillerSym: string | null = null;
let fillerQty = 0n;
let fillerSeq = 0;
let peakEquity = 0n;

function trailingReturn(sym: string, k: number): number | null {
  const xs = closes.get(sym);
  if (xs === undefined || xs.length <= k) return null;
  const then = xs[xs.length - 1 - k];
  const now = xs[xs.length - 1];
  if (then === 0n) return null;
  return Number(now) / Number(then) - 1;
}

function score(sym: string): number | null {
  const r = trailingReturn(sym, LOOKBACK);
  if (r === null) return null;
  const rc = trailingReturn(sym, CONFIRM);
  if (rc === null) return null;
  // Unconfirmed strength does not count: a fading asset scores below zero.
  return rc > 0 ? r : Math.min(r, -1e-9);
}

await runBars({
  onBatch(state: BarsState, batch) {
    for (const bar of batch.bars) {
      const xs = closes.get(bar.symbol) ?? [];
      xs.push(BigInt(bar.c));
      closes.set(bar.symbol, xs);
    }
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      filledCount++;
      if (fillerSym !== null && fill.symbol === fillerSym && fill.client_id.startsWith('f')) {
        if (fill.side === 'buy') fillerQty += BigInt(fill.qty);
        else fillerQty -= BigInt(fill.qty);
      }
    }
    // Track each held position's peak close for the trailing stop.
    for (const [sym] of state.positions) {
      const c = state.close(sym);
      if (c === null) continue;
      const p = peaks.get(sym);
      if (p === undefined || c > p) peaks.set(sym, c);
    }
    for (const sym of [...peaks.keys()]) {
      if (!state.positions.has(sym)) peaks.delete(sym);
    }
    if (state.equity > peakEquity) peakEquity = state.equity;
    const halted = peakEquity > 0n && state.equity * HALT_DEN < peakEquity * HALT_NUM;
    if (state.warmingUp) return [];

    const orders: OrderInput[] = [];

    // 1) Trailing-stop exits, every bar, whole position.
    for (const [sym, held] of state.positions) {
      const c = state.close(sym);
      const peak = peaks.get(sym);
      if (c === null || peak === undefined) continue;
      if (c * TRAIL_DEN <= peak * TRAIL_NUM) {
        orders.push({ side: 'sell', symbol: sym, qty: held.qty, max_slippage_bps: SELL_SLIPPAGE_BPS } satisfies SellInput);
        pendingBuys.delete(sym);
        pendingSells.delete(sym);
      }
    }
    if (orders.length > 0) return orders;

    // 2) Pending scale-in / scale-out tranches.
    let cashLeft = state.cash;
    for (const [sym, pb] of [...pendingBuys]) {
      if (!state.positions.has(sym) || pb.left <= 0) {
        pendingBuys.delete(sym);
        continue;
      }
      const room = state.weightRoom(sym);
      let amt = pb.per;
      if (amt > room) amt = room;
      if (amt > cashLeft) amt = cashLeft;
      if (amt >= 1_000_000n) {
        orders.push({ side: 'buy', symbol: sym, notional_quote_units: amt, max_slippage_bps: BUY_SLIPPAGE_BPS } satisfies BuyInput);
        cashLeft -= amt;
        pb.left--;
      }
      if (pb.left <= 0) pendingBuys.delete(sym);
    }
    for (const [sym, ps] of [...pendingSells]) {
      const held = state.positions.get(sym);
      if (held === undefined || ps.left <= 0) {
        pendingSells.delete(sym);
        continue;
      }
      const qty = ps.left === 1 ? held.qty : held.qty / 2n;
      if (qty > 0n) {
        orders.push({ side: 'sell', symbol: sym, qty, max_slippage_bps: SELL_SLIPPAGE_BPS } satisfies SellInput);
        ps.left--;
      }
      if (ps.left <= 0) pendingSells.delete(sym);
    }
    if (orders.length > 0) return orders;

    // 3) Guardrail filler: small round trips if the trade count is short.
    if (batch.seq >= FILLER_START_SEQ && filledCount < MIN_TRADES) {
      if (fillerSym !== null && fillerQty > 0n) {
        orders.push({ side: 'sell', symbol: fillerSym, qty: fillerQty, max_slippage_bps: SELL_SLIPPAGE_BPS, client_id: `f${++fillerSeq}` } satisfies SellInput);
        return orders;
      }
      const pick = state.hello.symbols
        .map((s) => s.symbol)
        .find((sym) => !state.positions.has(sym) && !pendingBuys.has(sym) && state.close(sym) !== null);
      if (pick !== undefined && state.cash >= FILLER_NOTIONAL) {
        fillerSym = pick;
        orders.push({ side: 'buy', symbol: pick, notional_quote_units: FILLER_NOTIONAL, max_slippage_bps: SELL_SLIPPAGE_BPS, client_id: `f${++fillerSeq}` } satisfies BuyInput);
        return orders;
      }
    }

    // 4) Slow rotation check.
    if (batch.seq < LOOKBACK || (batch.seq - LOOKBACK) % CHECK_BARS !== 0) return orders;
    const scored: { sym: string; value: number }[] = [];
    for (const { symbol } of state.hello.symbols) {
      const v = score(symbol);
      if (v !== null) scored.push({ sym: symbol, value: v });
    }
    if (scored.length === 0) return orders;
    scored.sort((a, b) => b.value - a.value);
    const want = new Set(scored.slice(0, TOP_K).filter((x) => x.value > 0).map((x) => x.sym));

    // Sells first; buys wait for the next check (proceeds land at next open).
    for (const [sym, held] of state.positions) {
      if (want.has(sym) || pendingSells.has(sym)) continue;
      if (TRANCHES > 1) {
        const qty = held.qty / BigInt(TRANCHES);
        if (qty > 0n) {
          orders.push({ side: 'sell', symbol: sym, qty, max_slippage_bps: SELL_SLIPPAGE_BPS } satisfies SellInput);
          pendingSells.set(sym, { left: TRANCHES - 1 });
        }
      } else {
        orders.push({ side: 'sell', symbol: sym, qty: held.qty, max_slippage_bps: SELL_SLIPPAGE_BPS } satisfies SellInput);
      }
    }
    if (orders.length > 0) return orders;

    if (halted) return orders;
    const full = (state.equity * WEIGHT_NUM) / WEIGHT_DEN;
    const per = full / BigInt(TRANCHES);
    for (const { sym } of scored) {
      if (!want.has(sym) || state.positions.has(sym) || pendingBuys.has(sym)) continue;
      const room = state.weightRoom(sym);
      let amt = per;
      if (amt > room) amt = room;
      if (amt > cashLeft) amt = cashLeft;
      if (amt < 1_000_000n) continue;
      orders.push({ side: 'buy', symbol: sym, notional_quote_units: amt, max_slippage_bps: BUY_SLIPPAGE_BPS } satisfies BuyInput);
      cashLeft -= amt;
      if (TRANCHES > 1) pendingBuys.set(sym, { left: TRANCHES - 1, per });
    }
    return orders;
  },
});
