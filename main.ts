// Pump Sprint Dec 21: deterministic paper-trading bot for the make.fun
// pumpfun-replay harness (agent-fun/replay/v2). Ranked by net PnL over a
// forward 6-hour pump.fun window: 10 SOL paper capital, at most 5 open
// positions (hello caps), each buy capped at 1% of the coin's real SOL
// reserve, and a breadth guardrail of round trips of at least 0.01 SOL on
// at least 20 distinct coins with max drawdown at most 50%. Only a net
// PnL above zero after fees can take a paid place.
//
// The lever, carried from the last runs and tightened: a volatility-regime
// filter plus anti-churn. Plain momentum rotation churns on pump.fun: it
// buys the vertical print, gets whipsawed by the next batches, stops out,
// and pays the ~1.25% round-trip fees again on the next coin. So this bot
// trades rarely and holds through chop:
//
// Entry (main lane) needs traction AND an orderly regime at once:
//   - liquidity: 22+ SOL real reserves, 35+ trades, 12+ distinct buyers,
//     so the ticket is small against the curve and the exit is real;
//   - flow: cumulative buy volume at least 1.5x sell volume;
//   - trend: price 1.3x-3.2x its first observed print, within 12% of its
//     peak, and still rising across the sampled steps;
//   - regime: the last sampled price steps (one sample per 25+ slots) are
//     calm -- mean absolute log step at most 7%, no step above 20%, and
//     the latest step neither a vertical chase print nor a falling knife.
//     A coin that only moves in 30% jumps makes any stop a coin flip.
//
// Anti-churn: at most one main buy per 300 slots and none within 200 slots
// after a main exit; each mint is tried once ever (no revenge re-entry);
// positions have a 600-slot minimum hold during which only the hard stop
// or a regime break can exit -- take-profit, trailing and stale exits wait
// for the hold to expire, so noise cannot shake the bot out of a position
// it just paid fees to open. Rotation happens only on a strong regime
// signal, never because a slot freed up.
//
// Sizing 0.22-0.50 SOL scaled by reserves, never above the harness cap.
// Exits are mechanical: +90% take-profit, -18% hard stop, a trailing stop
// armed after a +45% peak that fires on a 16% pullback, a stale exit when
// a long-held position is flat and its flow has died, and a 14,000-slot
// time cap. A drawdown guard halts new main buys if marked equity falls
// to 75% of starting cash.
//
// The scout lane exists only for the breadth guardrail: paced 0.02 SOL
// round trips on up to 26 distinct liquid mints, spread across the window
// (faster late if breadth is behind), exiting at +25% / -12% / 4,000
// slots. Everything flattens in the last 1,500 slots of the 54,000-slot
// window. Paper only; no clock and no randomness -- orders are a pure
// function of the hello/batch stream, so both grader executions agree.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
} from './vendor/makefun-bot.ts';

const SOL = LAMPORTS_PER_SOL;
const WINDOW_SLOTS = 54_000;
const FLATTEN_FROM = WINDOW_SLOTS - 1_500;
const NO_MAIN_BUYS_AFTER = WINDOW_SLOTS - 8_000;
const NO_SCOUT_BUYS_AFTER = WINDOW_SLOTS - 3_500;

// Wide enough that the 2-slot latency rarely rejects a decided order
// (dev grade showed 3 rejects at 1,000/2,500 bps); the regime gate, not
// slippage, is what keeps entries off vertical prints.
const BUY_SLIPPAGE_BPS = 2_000;
const SELL_SLIPPAGE_BPS = 3_500;
const MAX_ORDERS_PER_BATCH = 6;

// Main lane. Thresholds loosened after the first dev grade: at 30 SOL /
// 50 trades / 18 buyers the sampled universe produced too few entries to
// matter, while the regime + cooldown gates (the actual lever) stay.
const MIN_RESERVE = 22n * SOL;
const MIN_TRADES = 35;
const MIN_BUYERS = 12;
const BUY_VOL_FACTOR = 1.5;
const RUN_MIN = 1.3;
const RUN_MAX = 3.2;
const PEAK_FLOOR = 0.88;
const MAX_COIN_AGE = 12_000;
const STAKE_MIN = 220_000_000n; // 0.22 SOL
const STAKE_MAX = 500_000_000n; // 0.50 SOL
const BUY_COOLDOWN = 300; // slots between main buys
const POST_EXIT_COOLDOWN = 200; // slots after a main exit before rotating
const MIN_HOLD = 600; // slots before soft exits may fire
const TAKE_PROFIT = 1.9;
const HARD_STOP = 0.82;
const TRAIL_ARM = 1.45;
const TRAIL_FACTOR = 0.84;
const STALE_AFTER = 9_000;
const MAX_HOLD = 14_000;
const EQUITY_FLOOR = 0.75;

// Volatility regime, judged on price samples spaced at least 25 slots.
const SAMPLE_GAP = 25;
const SAMPLE_KEEP = 16;
const VOL_STEPS = 6;
const VOL_MIN_STEPS = 4;
const VOL_MEAN_MAX = 0.07;
const VOL_STEP_MAX = 0.2;
const LAST_STEP_MIN = -0.03;
const LAST_STEP_MAX = 0.1;

// Scout lane: breadth guardrail, bought cheap and paced. First dev grade
// reached only 13 round-trip coins (guardrail needs 20): at 15 SOL
// reserves and a 1,600-slot pace the sampled universe starves the lane,
// so reserves drop to 6 SOL, pace to 700 slots, exits quicken to free
// slots, and the late catch-up starts earlier.
const SCOUT_STAKE = 20_000_000n; // 0.02 SOL, above the 0.01 round-trip floor
const SCOUT_TARGET = 26;
const SCOUT_MIN_RESERVE = 6n * SOL;
const SCOUT_PACE = 700;
const SCOUT_PACE_LATE = 250;
const SCOUT_TAKE_PROFIT = 1.25;
const SCOUT_STOP = 0.88;
const SCOUT_MAX_HOLD = 4_000;
const SCOUT_MIN_HOLD = 200;

interface CoinStats {
  firstPrice: number;
  peakPrice: number;
  firstSeenSlot: number;
  lastTradeSlot: number;
  buyVol: number;
  sellVol: number;
  buyers: Set<string>;
  samples: number[];
  lastSampleSlot: number;
}

interface Held {
  kind: 'main' | 'scout';
  entrySlot: number;
  peakRatio: number;
  sellSent: boolean;
}

// Run state: a pure function of the batches seen so far.
let firstSlot: number | null = null;
let startCash = 0n;
let lastMainBuySlot = -1_000_000;
let lastMainExitSlot = -1_000_000;
let lastScoutSlot = -1_000_000;
let lastPruneSlot = 0;
const stats = new Map<string, CoinStats>();
const tried = new Set<string>(); // every mint ever bought, either lane
const held = new Map<string, Held>();

function spotPrice(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.virtual_token_reserves <= 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

function statsFor(mint: string, slot: number): CoinStats {
  let st = stats.get(mint);
  if (st === undefined) {
    st = {
      firstPrice: 0,
      peakPrice: 0,
      firstSeenSlot: slot,
      lastTradeSlot: slot,
      buyVol: 0,
      sellVol: 0,
      buyers: new Set(),
      samples: [],
      lastSampleSlot: -1_000_000,
    };
    stats.set(mint, st);
  }
  return st;
}

/** Fold this batch's trades into per-coin flow, peak and regime samples. */
function observe(state: BotState, batch: Batch): void {
  const touched = new Set<string>();
  for (const e of batch.events) {
    if (e.event !== 'TradeEvent') continue;
    const st = statsFor(e.mint, batch.slot);
    st.lastTradeSlot = batch.slot;
    const vol = Number(BigInt(e.quote_amount)) / 1e9;
    if (e.is_buy) {
      st.buyVol += vol;
      if (st.buyers.size < 64) st.buyers.add(e.user);
    } else {
      st.sellVol += vol;
    }
    touched.add(e.mint);
  }
  for (const mint of touched) {
    const price = spotPrice(state, mint);
    if (price <= 0) continue;
    const st = statsFor(mint, batch.slot);
    if (st.firstPrice <= 0) st.firstPrice = price;
    if (price > st.peakPrice) st.peakPrice = price;
    if (batch.slot - st.lastSampleSlot >= SAMPLE_GAP) {
      st.samples.push(price);
      if (st.samples.length > SAMPLE_KEEP) st.samples.shift();
      st.lastSampleSlot = batch.slot;
    }
  }
  // Keep memory bounded: forget stale coins we neither hold nor may enter.
  if (batch.slot - lastPruneSlot >= 5_000) {
    lastPruneSlot = batch.slot;
    for (const [mint, st] of stats) {
      if (!held.has(mint) && batch.slot - st.lastTradeSlot > 20_000) stats.delete(mint);
    }
  }
}

/** Log steps between the most recent samples, oldest first. */
function recentSteps(st: CoinStats): number[] {
  const s = st.samples.slice(-(VOL_STEPS + 1));
  const steps: number[] = [];
  for (let i = 1; i < s.length; i++) {
    if (s[i - 1] > 0 && s[i] > 0) steps.push(Math.log(s[i] / s[i - 1]));
  }
  return steps;
}

/** Orderly-regime gate: calm steps, no jumps, no vertical chase print. */
function regimeOk(st: CoinStats): boolean {
  const steps = recentSteps(st);
  if (steps.length < VOL_MIN_STEPS) return false;
  let total = 0;
  for (const step of steps) {
    if (Math.abs(step) > VOL_STEP_MAX) return false;
    total += Math.abs(step);
  }
  if (total / steps.length > VOL_MEAN_MAX) return false;
  const last = steps[steps.length - 1];
  if (last < LAST_STEP_MIN || last > LAST_STEP_MAX) return false;
  // Still rising across the sample window, not rolling over.
  const s = st.samples;
  return s[s.length - 1] > s[Math.max(0, s.length - 5)] * 1.04;
}

/** Regime break while held: a violent down-step through the recent peak. */
function regimeBroke(st: CoinStats | undefined, price: number): boolean {
  if (st === undefined || st.peakPrice <= 0) return false;
  if (price > st.peakPrice * 0.8) return false;
  const steps = recentSteps(st);
  return steps.length > 0 && steps[steps.length - 1] < -0.1;
}

function mainCandidate(state: BotState, mint: string, slot: number): bigint | null {
  if (tried.has(mint) || held.has(mint)) return null;
  const curve = state.curves.get(mint);
  const st = stats.get(mint);
  if (curve === undefined || curve.complete || st === undefined) return null;
  if (curve.real_quote_reserves < MIN_RESERVE) return null;
  if (curve.trades < MIN_TRADES || st.buyers.size < MIN_BUYERS) return null;
  if (slot - st.firstSeenSlot > MAX_COIN_AGE) return null;
  if (st.buyVol < st.sellVol * BUY_VOL_FACTOR) return null;
  const price = spotPrice(state, mint);
  if (price <= 0 || st.firstPrice <= 0) return null;
  const run = price / st.firstPrice;
  if (run < RUN_MIN || run > RUN_MAX) return null;
  if (price < st.peakPrice * PEAK_FLOOR) return null;
  if (!regimeOk(st)) return null;
  // Stake scales with depth: 0.22 SOL at 22 SOL reserves to 0.50 at 120+.
  const reserveSol = Number(curve.real_quote_reserves) / 1e9;
  const scaled = BigInt(Math.round((0.22 + Math.min(0.28, (reserveSol - 22) / 350)) * 1e9));
  const stake = scaled < STAKE_MIN ? STAKE_MIN : scaled > STAKE_MAX ? STAKE_MAX : scaled;
  const cap = state.maxBuyLamports(mint);
  const amount = stake < cap ? stake : cap;
  return amount >= STAKE_MIN ? amount : null;
}

function scoutCandidate(state: BotState, mint: string): boolean {
  if (tried.has(mint) || held.has(mint)) return false;
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.complete) return false;
  if (curve.real_quote_reserves < SCOUT_MIN_RESERVE) return false;
  if (curve.trades < 12) return false;
  return state.maxBuyLamports(mint) >= SCOUT_STAKE;
}

/** Marked equity: cash plus positions at spot, over starting cash. */
function equityRatio(state: BotState): number {
  if (startCash <= 0n) return 1;
  let equity = Number(state.cash);
  for (const [mint, pos] of state.positions) {
    const price = spotPrice(state, mint);
    equity += price > 0 ? Number(pos.token_amount) * price : Number(pos.cost_lamports);
  }
  return equity / Number(startCash);
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot === null) {
      firstSlot = batch.slot;
      startCash = BigInt(state.hello.capital.lamports);
    }
    const elapsed = batch.slot - firstSlot;
    observe(state, batch);

    // Reconcile held bookkeeping with fills: a mint no longer in positions
    // and with no buy pending has exited (our sell, completion, flatten).
    for (const [mint, h] of held) {
      const pendingBuy = [...state.pending.values()].some(
        (p) => p.order.side === 'buy' && p.order.mint === mint,
      );
      if (!state.positions.has(mint) && !pendingBuy && batch.slot > h.entrySlot) {
        if (h.kind === 'main') lastMainExitSlot = batch.slot;
        held.delete(mint);
      }
    }

    const orders: OrderInput[] = [];
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();

    // Exits first: hard rules any time, soft rules only after min hold.
    for (const [mint, pos] of state.positions) {
      if (orders.length >= MAX_ORDERS_PER_BATCH) break;
      const h = held.get(mint);
      if (h === undefined || h.sellSent) continue;
      const curve = state.curves.get(mint);
      if (curve !== undefined && curve.complete) continue;
      const price = spotPrice(state, mint);
      if (price <= 0 || pos.cost_lamports <= 0n) continue;
      const ratio = (Number(pos.token_amount) * price) / Number(pos.cost_lamports);
      if (ratio > h.peakRatio) h.peakRatio = ratio;
      const age = batch.slot - h.entrySlot;
      let exit = elapsed >= FLATTEN_FROM;
      if (h.kind === 'main') {
        if (ratio <= HARD_STOP || regimeBroke(stats.get(mint), price)) exit = true;
        else if (age >= MIN_HOLD) {
          if (ratio >= TAKE_PROFIT) exit = true;
          else if (h.peakRatio >= TRAIL_ARM && ratio <= h.peakRatio * TRAIL_FACTOR) exit = true;
          else if (age >= MAX_HOLD) exit = true;
          else if (age >= STALE_AFTER && ratio > 0.92 && ratio < 1.08) exit = true;
        }
      } else {
        if (ratio <= SCOUT_STOP) exit = true;
        else if (age >= SCOUT_MIN_HOLD && (ratio >= SCOUT_TAKE_PROFIT || age >= SCOUT_MAX_HOLD)) {
          exit = true;
        }
      }
      if (!exit || free < tx) continue;
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      h.sellSent = true;
      free -= tx;
    }
    if (elapsed >= FLATTEN_FROM) return orders;

    // Main entry: one at a time, cooldown-gated, strongest reserve first.
    const mainGateOpen =
      elapsed < NO_MAIN_BUYS_AFTER &&
      batch.slot - lastMainBuySlot >= BUY_COOLDOWN &&
      batch.slot - lastMainExitSlot >= POST_EXIT_COOLDOWN &&
      equityRatio(state) >= EQUITY_FLOOR;
    if (mainGateOpen && slotsFree > 0 && orders.length < MAX_ORDERS_PER_BATCH) {
      let bestMint: string | null = null;
      let bestAmount = 0n;
      let bestReserve = 0n;
      for (const mint of stats.keys()) {
        const amount = mainCandidate(state, mint, batch.slot);
        if (amount === null) continue;
        const reserve = state.curves.get(mint)?.real_quote_reserves ?? 0n;
        if (reserve > bestReserve) {
          bestReserve = reserve;
          bestMint = mint;
          bestAmount = amount;
        }
      }
      if (bestMint !== null && free >= bestAmount + tx) {
        orders.push({
          side: 'buy',
          mint: bestMint,
          quote_lamports: bestAmount,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        tried.add(bestMint);
        held.set(bestMint, { kind: 'main', entrySlot: batch.slot, peakRatio: 1, sellSent: false });
        lastMainBuySlot = batch.slot;
        free -= bestAmount + tx;
        slotsFree -= 1;
      }
    }

    // Scout entry: paced breadth, faster late if behind target. Keep one
    // slot free for the main lane unless breadth is urgent.
    const breadth = tried.size;
    const pace = elapsed > 25_000 && breadth < SCOUT_TARGET - 2 ? SCOUT_PACE_LATE : SCOUT_PACE;
    // Main lane already had first pick this batch; scouts may take the
    // last slot too, breadth is a hard guardrail and main entries are rare.
    const scoutSlotOk = slotsFree >= 1;
    if (
      elapsed < NO_SCOUT_BUYS_AFTER &&
      breadth < SCOUT_TARGET &&
      batch.slot - lastScoutSlot >= pace &&
      scoutSlotOk &&
      orders.length < MAX_ORDERS_PER_BATCH &&
      free >= SCOUT_STAKE + tx
    ) {
      let bestMint: string | null = null;
      let bestReserve = 0n;
      for (const mint of stats.keys()) {
        if (!scoutCandidate(state, mint)) continue;
        const reserve = state.curves.get(mint)?.real_quote_reserves ?? 0n;
        if (reserve > bestReserve) {
          bestReserve = reserve;
          bestMint = mint;
        }
      }
      if (bestMint !== null) {
        orders.push({
          side: 'buy',
          mint: bestMint,
          quote_lamports: SCOUT_STAKE,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        tried.add(bestMint);
        held.set(bestMint, { kind: 'scout', entrySlot: batch.slot, peakRatio: 1, sellSent: false });
        lastScoutSlot = batch.slot;
        free -= SCOUT_STAKE + tx;
        slotsFree -= 1;
      }
    }

    return orders;
  },
});
