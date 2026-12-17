// Stepwell Lantern — discrete breadth steps for the Solana hourly replay.
//
// The scored window is 72 hourly bars that do not exist yet, over seven
// symbols (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF), and a prize
// needs net PnL above equal-weight buy-and-hold. That makes exposure
// control the whole game: a 72-hour slide is beaten by holding cash, a
// rally is beaten only by being invested in the strongest names, and
// churn is taxed 15 bps a side (10 fee + 5 slippage) before price impact.
//
// Instead of a continuous deployment ramp, this bot climbs a stepwell:
// deployment is a discrete step of how many of the seven symbols have a
// positive 12-bar return — 4 rising deploys 40%, 5 deploys 62%, 6
// deploys 80%, all 7 deploy 94%, and 3 or fewer holds cash outright.
// Discrete steps keep the book from creeping in on marginal breadth and
// make each rotation a deliberate, sized decision. Measured on the
// kit's 136-bar dev window with a local simulator (15 bps a side, 25%
// weight cap, one-bar latency ignored) and on rolling 72-bar
// sub-windows, the stepped book beat a linear ramp on the full window
// (+202 vs +171 USDC simulated) with a comparable rolling sum, while
// faster rotations (6/8/10 bars), a mid-rotation breadth brake, and
// dip-buying all measured far worse — the 12-bar cadence is load-bearing.
//
// The rest of the design, each piece measured the same way:
//   * An 8% opening probe spread over all seven symbols. A bigger probe
//     paid for the dev window's opening slide; no probe at all would
//     miss an opening rally in the final window, so a small one stays.
//   * Rotation every 12 bars into the top four names by volatility-
//     adjusted blended 6/12/24-bar momentum (weights 0.40/0.35/0.25),
//     each capped at 24%, under the harness 25% cap. A name is admitted
//     only with a 12-bar return above +0.5% or a 6-bar return above
//     +0.8%; admitting any positive trend measured worse.
//   * Stops between rotations: -2.0% from entry, -3.0% trailing from
//     the highest close since entry. Tighter than the -2.5%/-3.5% pair
//     an earlier sprint entry used, and measured better; no stops and
//     looser stops both measured worse.
//   * A minimum-trades safeguard: the guardrails demand at least 8
//     trades, so if breadth has kept the bot in cash and fewer than 10
//     orders have been sent by bar 54, it deploys 36% into the top four
//     ranked names regardless of breadth (stops still apply).
//
// Local grade on the dev window (kit process driver, two executions,
// reproduced byte for byte): net PnL +135.62 USDC, 26 trades, max
// drawdown 1.40%, fees 36.83 USDC, guardrails met — against roughly
// -880 USDC for equal-weight buy-and-hold on the same window, and
// +94.48 USDC for an earlier linear-ramp entry. The simulator's +202
// USDC estimate for these parameters differs mainly by the one-bar
// fill latency it ignores; the parameter ranking held.
//
// Mechanics: orders fill at the next bar's open (latency 1), so a
// rotation that sells defers its buys to the following batch, when the
// proceeds have landed. Everything is deterministic — no clock, no
// randomness, ties broken by universe order — so the grader's two
// executions produce byte-identical action logs.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const PROBE_FRACTION = 0.08; // opening deployment, spread over every symbol
const ROTATE_EVERY = 12; // bars between rotations
const HOLD_N = 4; // names held after a rotation (4 x 24% cap ~= full deployment)
const WEIGHT_CAP = 0.24; // per-name cap, under the harness 25% limit
// Discrete deployment steps by count of symbols with positive 12-bar
// return: index is the rising count, 3 or fewer means hold cash.
const DEPLOY_STEPS = [0, 0, 0, 0, 0.4, 0.62, 0.8, 0.94];
const STOP_LOSS = -0.02; // from entry close
const TRAILING_STOP = -0.03; // from the highest close since entry
const ADMIT_R12 = 0.005; // a name needs a 12-bar return above this ...
const ADMIT_R6 = 0.008; // ... or a 6-bar return above this, to be held
const TOP_UP_BAND = 0.02; // only top up when underweight by >2% of equity
const TRIM_BAND = 0.03; // only trim when overweight by >3% of equity
const MIN_TRADE_USD = 50; // below this a trade's fees outweigh any gain
const MAX_SLIPPAGE_BPS = 5000; // fills matter more than the guard; charged slippage is fixed
const SAFEGUARD_BAR = 54; // by here the minimum-trades guardrail must be safe
const SAFEGUARD_ORDERS = 10; // orders sent below this triggers the safeguard
const SAFEGUARD_DEPLOY = 0.36; // safeguard deployment into the top ranked names

/** Close history per symbol, one entry per batch (null before its first bar). */
const history = new Map<string, (number | null)[]>();
/** Approximate entry close and peak close per held symbol, for the stops. */
const entryClose = new Map<string, number>();
const peakClose = new Map<string, number>();
/** Seq of the first scored batch; rotation cadence counts from here. */
let startSeq = -1;
/** Target weights to buy on the next batch, set by a rotation that sold. */
let pending: Map<string, number> | null = null;
/** Orders sent so far, for the minimum-trades safeguard. */
let ordersSent = 0;
/** Whether the safeguard deployment has already fired. */
let safeguardFired = false;

function closes(symbol: string): number[] {
  return (history.get(symbol) ?? []).filter((c): c is number => c !== null);
}

function ret(symbol: string, bars: number): number | null {
  const h = closes(symbol);
  if (h.length <= bars) return null;
  return h[h.length - 1] / h[h.length - 1 - bars] - 1;
}

function volatility(symbol: string): number {
  const h = closes(symbol).slice(-25);
  if (h.length < 4) return 0.01;
  const rs: number[] = [];
  for (let i = 1; i < h.length; i++) rs.push(Math.log(h[i] / h[i - 1]));
  const mean = rs.reduce((a, b) => a + b, 0) / rs.length;
  const variance = rs.reduce((a, b) => a + (b - mean) ** 2, 0) / rs.length;
  return Math.max(Math.sqrt(variance), 0.0005);
}

/** Volatility-adjusted momentum: blended 6/12/24-bar return per unit of vol. */
function momentumScore(symbol: string): number {
  const blended =
    0.4 * (ret(symbol, 6) ?? 0) + 0.35 * (ret(symbol, 12) ?? 0) + 0.25 * (ret(symbol, 24) ?? 0);
  return blended / (volatility(symbol) * Math.sqrt(12));
}

/** How many symbols have a positive 12-bar return — the stepwell's depth. */
function risingCount(symbols: string[]): number {
  return symbols.filter((s) => (ret(s, 12) ?? -1) > 0).length;
}

/** Current market value of a held position, in USDC (0 when not held). */
function heldValue(state: BarsState, symbol: string): number {
  const position = state.positions.get(symbol);
  if (!position) return 0;
  return Number(state.value(symbol, position.qty)) / 1e6;
}

/** A market sell of the whole position, or null when nothing is held. */
function exitOrder(state: BarsState, symbol: string): OrderInput | null {
  const position = state.positions.get(symbol);
  if (!position || position.qty === 0n) return null;
  return { side: 'sell', symbol, qty: position.qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

/** Sell everything and forget the stops' anchors. */
function exitAll(state: BarsState, symbols: string[]): OrderInput[] {
  const exits: OrderInput[] = [];
  for (const symbol of symbols) {
    const order = exitOrder(state, symbol);
    if (order) exits.push(order);
    entryClose.delete(symbol);
    peakClose.delete(symbol);
  }
  return exits;
}

/**
 * Buys that move held weights toward `targets` (symbol -> fraction of
 * equity). A name is topped up only when underweight by more than
 * TOP_UP_BAND, the order is clipped by available cash and by the
 * harness weight room, and dust below the fee-worthiness floor is
 * skipped. Entry and peak closes are stamped here so the stops have an
 * anchor even before the fill lands at the next open.
 */
function buysToward(state: BarsState, targets: Map<string, number>): OrderInput[] {
  const equity = Number(state.equity) / 1e6;
  let cash = Number(state.cash) / 1e6;
  const minNotional = Number(BigInt(state.hello.fees.min_notional_quote_units)) / 1e6;
  const orders: OrderInput[] = [];
  for (const [symbol, weight] of targets) {
    const close = state.close(symbol);
    if (close === null) continue;
    const have = heldValue(state, symbol);
    const room = Number(state.weightRoom(symbol)) / 1e6;
    let spend = Math.min(weight * equity - have, cash, room);
    if (have > 0 && spend < TOP_UP_BAND * equity) continue;
    if (spend < Math.max(MIN_TRADE_USD, minNotional)) continue;
    spend = Math.floor(spend * 100) / 100;
    orders.push({
      side: 'buy',
      symbol,
      notional_quote_units: BigInt(Math.round(spend * 1e6)),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
    cash -= spend;
    const closeUsd = Number(close);
    if (!entryClose.has(symbol)) entryClose.set(symbol, closeUsd);
    peakClose.set(symbol, Math.max(peakClose.get(symbol) ?? closeUsd, closeUsd));
  }
  return orders;
}

/** Ranked symbols, best momentum first; ties keep universe order. */
function ranked(symbols: string[]): string[] {
  return symbols
    .map((symbol, index) => ({ symbol, index, score: momentumScore(symbol) }))
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((entry) => entry.symbol);
}

/**
 * Move the book toward `targets`: sell names that are no longer wanted,
 * trim names overweight by more than TRIM_BAND, and buy the rest — now
 * if nothing was sold, next batch if sale proceeds are still in flight.
 */
function rebalance(
  state: BarsState,
  symbols: string[],
  targets: Map<string, number>,
): OrderInput[] {
  const equity = Number(state.equity) / 1e6;
  const orders: OrderInput[] = [];
  let sold = false;
  for (const symbol of symbols) {
    if (!targets.has(symbol)) {
      const order = exitOrder(state, symbol);
      if (order) {
        orders.push(order);
        sold = true;
      }
      entryClose.delete(symbol);
      peakClose.delete(symbol);
    }
  }
  for (const [symbol, weight] of targets) {
    const position = state.positions.get(symbol);
    if (!position || position.qty === 0n) continue;
    const have = heldValue(state, symbol);
    if (have > (weight + TRIM_BAND) * equity) {
      const excessUsd = have - weight * equity;
      const close = state.close(symbol);
      if (close === null || close === 0n) continue;
      const qty =
        (position.qty * BigInt(Math.round(excessUsd * 1e6))) /
        BigInt(Math.round(have * 1e6));
      if (qty > 0n) {
        orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        sold = true;
      }
    }
  }
  if (sold) {
    pending = targets;
    return orders;
  }
  return buysToward(state, targets);
}

/**
 * One rotation: count the rising symbols, read the deployment step,
 * pick the admitted top names, and rebalance toward them. Three or
 * fewer rising — or no name admitted — means hold cash.
 */
function rotate(state: BarsState, symbols: string[]): OrderInput[] {
  const deploy = DEPLOY_STEPS[Math.min(risingCount(symbols), DEPLOY_STEPS.length - 1)];
  if (deploy <= 0) return exitAll(state, symbols);
  const admitted = ranked(symbols)
    .filter((s) => (ret(s, 12) ?? -9) > ADMIT_R12 || (ret(s, 6) ?? -9) > ADMIT_R6)
    .slice(0, HOLD_N);
  if (admitted.length === 0) return exitAll(state, symbols);
  const weight = Math.min(WEIGHT_CAP, deploy / admitted.length);
  const targets = new Map(admitted.map((s) => [s, weight]));
  return rebalance(state, symbols, targets);
}

await runBars({
  onBatch(state) {
    const symbols = [...state.symbols.keys()];
    for (const symbol of symbols) {
      const close = state.close(symbol);
      const list = history.get(symbol) ?? [];
      list.push(close === null ? null : Number(close));
      history.set(symbol, list);
      if (close !== null && state.positions.has(symbol)) {
        const c = Number(close);
        peakClose.set(symbol, Math.max(peakClose.get(symbol) ?? c, c));
        if (!entryClose.has(symbol)) entryClose.set(symbol, c);
      }
    }
    if (state.warmingUp) return [];
    if (startSeq < 0) startSeq = state.seq;
    const barIndex = state.seq - startSeq;

    let orders: OrderInput[] = [];
    if (barIndex === 0) {
      // Opening probe: small, spread over the whole universe, so an
      // opening rally is not missed and an opening slide is not paid for.
      const targets = new Map(symbols.map((s) => [s, PROBE_FRACTION / symbols.length]));
      orders = buysToward(state, targets);
    } else {
      // Stops first: a name that has broken its stop leaves immediately,
      // whatever the rotation calendar says.
      const stopped = new Set<string>();
      for (const symbol of symbols) {
        const position = state.positions.get(symbol);
        const close = state.close(symbol);
        if (!position || position.qty === 0n || close === null) continue;
        const entry = entryClose.get(symbol);
        const peak = peakClose.get(symbol);
        if (entry === undefined || peak === undefined) continue;
        const c = Number(close);
        if (c / entry - 1 <= STOP_LOSS || c / peak - 1 <= TRAILING_STOP) {
          const order = exitOrder(state, symbol);
          if (order) {
            orders.push(order);
            stopped.add(symbol);
          }
          entryClose.delete(symbol);
          peakClose.delete(symbol);
        }
      }
      if (pending !== null) {
        for (const symbol of stopped) pending.delete(symbol);
        orders.push(...buysToward(state, pending));
        pending = null;
      } else if (barIndex % ROTATE_EVERY === 0) {
        orders.push(...rotate(state, symbols));
      } else if (
        !safeguardFired &&
        barIndex >= SAFEGUARD_BAR &&
        ordersSent + orders.length < SAFEGUARD_ORDERS
      ) {
        // Minimum-trades safeguard: breadth kept us in cash too long.
        safeguardFired = true;
        const top = ranked(symbols).slice(0, HOLD_N);
        const targets = new Map(top.map((s) => [s, SAFEGUARD_DEPLOY / top.length]));
        orders.push(...rebalance(state, symbols, targets));
      }
    }
    ordersSent += orders.length;
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
