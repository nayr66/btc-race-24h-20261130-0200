// Dip-buy mean-reversion for cbBTC/USDC, long only, 1-minute bars.
// Entry: btc-race-24h-20261130-0200 ($100, dev gate PnL > 0, race 24h live).
//
// Why this shape: on 1-minute bars the noise is ~7 bps against a round trip
// of ~15-45 bps (fees 4 + slippage 2 per side, plus constant-product impact
// that grows with size), so signal-chasing bots churn themselves to death —
// the kit's own ema-cross baseline makes 58 trades and loses $86 on this dev
// window, and every trend/breakout variant Suzy graded loses too. What this
// window actually pays for is buying capitulation: price stretched far below
// its own 60-bar mean snaps back. This bot buys only when the close is at
// least DIP_BPS under the SMA60 (a real stretch, not noise), then sells when
// the close recovers to EXIT_BPS above the SMA60, or on a trailing stop from
// the peak since entry, or after a time stop so a dead position cannot sit
// through the flatten. Few trades, full size, deterministic: no clock, no
// random, no environment; every number below is fixed in this file.
// A small late probe guarantees the >=1-trade guardrail on a window with no
// qualifying dip: if nothing has traded by PROBE_SEQ, it buys PROBE_BPS of
// cash under the same exits.
import { BPS, runBars, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SMA_SPAN = 60;
const DIP_BPS = 120;
const EXIT_BPS = 100;
const TRAIL_BPS = 250;
const TIME_STOP = 360;
const GUARD_SPAN = 240;
const GUARD_BPS = 400;
const SIZE_BPS = 10000;
const PROBE_SEQ = 1300;
const PROBE_BPS = 1000;
const MAX_SLIPPAGE_BPS = 150;

const closes: number[] = [];
/** Highest close since the current position was filled (null while flat). */
let peakSinceEntry: number | null = null;
/** Bar seq at which the current position was decided (for the time stop). */
let entrySeq = -1;
/** Whether this run has ever bought (the guardrail needs >= 1 trade). */
let everTraded = false;

function sma(span: number): number | null {
  if (closes.length < span) return null;
  let s = 0;
  for (let i = closes.length - span; i < closes.length; i++) s += closes[i];
  return s / span;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const c = Number(bar.c);
      closes.push(c);
      const held = state.positions.get(bar.symbol);
      if (held !== undefined && (peakSinceEntry === null || c > peakSinceEntry)) {
        peakSinceEntry = c;
      }
    }
    const orders: (SellInput | BuyInput)[] = [];
    if (state.warmingUp) return orders;
    const symbol = 'CBBTC';
    const close = state.close(symbol);
    if (close === null) return orders;
    const c = Number(close);
    const mean = sma(SMA_SPAN);
    const held = state.positions.get(symbol);
    if (held !== undefined) {
      const recovered = mean !== null && c * 10000 >= mean * (10000 + EXIT_BPS);
      const trailHit = peakSinceEntry !== null && c * 10000 <= peakSinceEntry * (10000 - TRAIL_BPS);
      const timedOut = entrySeq >= 0 && state.seq - entrySeq >= TIME_STOP;
      if (recovered || trailHit || timedOut) {
        peakSinceEntry = null;
        entrySeq = -1;
        orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
      return orders;
    }
    const guardMean = sma(GUARD_SPAN);
    const notCrashing = guardMean === null || c * 10000 >= guardMean * (10000 - GUARD_BPS);
    const dip = mean !== null && c * 10000 <= mean * (10000 - DIP_BPS) && notCrashing;
    const probe = !everTraded && state.seq >= PROBE_SEQ;
    if (dip || probe) {
      const { caps, fees } = state.hello;
      const wantBps = dip ? SIZE_BPS : PROBE_BPS;
      const bySize = (BigInt(wantBps) * state.cash) / BPS;
      const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
      const slice = bySize < byWeight ? bySize : byWeight;
      if (slice !== 0n && slice >= BigInt(fees.min_notional_quote_units)) {
        entrySeq = state.seq;
        peakSinceEntry = c;
        everTraded = true;
        orders.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }
    return orders;
  },
});
