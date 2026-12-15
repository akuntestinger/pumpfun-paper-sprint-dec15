// Exhaustion-reclaim core + cost-ranked pacing probes.
//
// Two sleeves, both long-only and fully deterministic (slot time only; no
// clock, randomness, I/O, network or environment reads):
//
// 1. Core: buy a curve only after a 30-45% capitulation from its recent high
//    where sell volume has decayed to at most `sellDecayMax` of the prior
//    window (sellers exhausted), price has reclaimed its short VWAP and is
//    off the local low, net flow is positive, and at least eight distinct
//    buyers participated without one dominating. One confirmed add after
//    +10%; exits are a partial take-profit, a trailing stop once armed, a
//    hard stop, a time/stale stop, and an immediate exit on a creator dump.
//    If the curve is instead being pushed toward completion (large real
//    reserve plus strong inflow) the partial take-profit is skipped and the
//    trail tightens, riding the graduation approach.
// 2. Pacing probes: tiny 0.012 SOL round trips on the cheapest-to-trade
//    liquid, quiet curves, paced by elapsed slots toward 34 distinct
//    round-tripped coins. This insures the 20-coin minimum bar in a quiet
//    final window at a small, known fee drag, while the core sleeve is the
//    only part expected to make money.
//
// Money amounts sent to the harness are bigint lamports. Prices and flow
// statistics are plain numbers derived from reserves and trade sizes; every
// candidate ranking has an explicit mint tie-break.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  // core signal
  minAgeSlots: number;
  realMinSol: number;
  realMaxSol: number;
  drawdownLow: number;
  drawdownHigh: number;
  sellDecayMax: number;
  minPrevSellSol: number;
  vwapWindow: number;
  reclaimOffLow: number;
  flowWindow: number;
  flowMinSol: number;
  minBuyers: number;
  maxBuyerShare: number;
  creatorSellBlockSlots: number;
  // core sizing and exits
  trancheSol: number;
  addStep: number;
  addSol: number;
  maxPositionSol: number;
  maxCoreOpen: number;
  maxExposureSol: number;
  tp1: number;
  trailArm: number;
  trail: number;
  gradTrail: number;
  gradRealSol: number;
  gradFlow60Sol: number;
  stopLoss: number;
  maxHoldSlots: number;
  staleSlots: number;
  buySlippageBps: number;
  sellSlippageBps: number;
  // pacing probes
  probeSol: number;
  targetCoinsCap: number;
  pacingBase: number;
  pacingPerHour: number;
  slotsPerHour: number;
  probeRealMinSol: number;
  probeMinAgeSlots: number;
  probeMaxRange60: number;
  probeMaxStaleSlots: number;
  probeBuySlippageBps: number;
  probeCooldownSlots: number;
}

// Parameters are grouped by the sleeve that consumes them so a sweep can
// vary one sleeve's knobs without touching the other, and so the reason
// each band exists stays next to its numbers. PARAMS below is just the
// merge of the three groups; validateParams() then checks the cross-field
// invariants the logic silently relies on (ordered bands, sizing caps that
// nest, probe size above the counted round-trip bar, ...). A parameter set
// that breaks one of those would not fail loudly in onBatch -- it would
// quietly trade differently -- so it is rejected at construction instead.

// Core entry signal: only a capitulation that is already being reclaimed.
// The drawdown band excludes both shallow dips (no exhaustion yet) and
// near-total collapses (usually a dead or rugged curve, not a reclaim).
const CORE_SIGNAL_PARAMS = {
  minAgeSlots: 600,
  realMinSol: 6,
  realMaxSol: 60,
  drawdownLow: 0.3,
  drawdownHigh: 0.45,
  sellDecayMax: 0.2,
  minPrevSellSol: 0.25,
  vwapWindow: 120,
  reclaimOffLow: 0.04,
  flowWindow: 90,
  flowMinSol: 0.4,
  minBuyers: 8,
  maxBuyerShare: 0.4,
  creatorSellBlockSlots: 250,
};

// Core sizing and exits: first tranche is deliberately smaller than the
// confirmed add, so most capital only goes in after price proves the
// reclaim. Take-profit sits above the trail arm, and the graduation trail
// is tighter than the normal trail because a curve nearing completion can
// reverse violently once inflow stalls.
const CORE_EXIT_PARAMS = {
  trancheSol: 0.12,
  addStep: 0.1,
  addSol: 0.2,
  maxPositionSol: 0.35,
  maxCoreOpen: 3,
  maxExposureSol: 1.0,
  tp1: 0.28,
  trailArm: 0.18,
  trail: 0.14,
  gradTrail: 0.1,
  gradRealSol: 55,
  gradFlow60Sol: 0.8,
  stopLoss: 0.11,
  maxHoldSlots: 750,
  staleSlots: 300,
  buySlippageBps: 600,
  sellSlippageBps: 5000,
};

// Pacing probes: probeSol must stay above the 0.01 SOL counted round-trip
// bar or a probe would not count toward the distinct-coin minimum; the
// pacing target spreads probes over elapsed time instead of front-loading
// them, so a quiet final window still gets covered.
const PROBE_PARAMS = {
  probeSol: 0.012,
  targetCoinsCap: 34,
  pacingBase: 12,
  pacingPerHour: 4,
  slotsPerHour: 16800,
  probeRealMinSol: 2.5,
  probeMinAgeSlots: 120,
  probeMaxRange60: 0.25,
  probeMaxStaleSlots: 45,
  probeBuySlippageBps: 300,
  probeCooldownSlots: 30,
};

export const PARAMS: Params = {
  ...CORE_SIGNAL_PARAMS,
  ...CORE_EXIT_PARAMS,
  ...PROBE_PARAMS,
};

function invariant(ok: boolean, message: string): void {
  if (!ok) throw new RangeError(`invalid strategy params: ${message}`);
}

/**
 * Reject parameter sets that break the ordering/nesting assumptions the
 * trading logic relies on. Returns the set unchanged when it is sane, so
 * callers can write `const p = validateParams(params)`.
 */
export function validateParams(p: Params): Params {
  // Every field must be a finite number; a NaN would make every comparison
  // in onBatch false and silently disable a sleeve.
  for (const [name, value] of Object.entries(p)) {
    invariant(Number.isFinite(value), `${name} must be finite, got ${value}`);
  }

  // Core signal bands must be ordered and inside their natural ranges.
  invariant(p.minAgeSlots > 0, 'minAgeSlots must be positive');
  invariant(p.realMinSol > 0 && p.realMinSol < p.realMaxSol,
    'real reserve band must satisfy 0 < realMinSol < realMaxSol');
  invariant(p.drawdownLow > 0 && p.drawdownLow < p.drawdownHigh && p.drawdownHigh < 1,
    'drawdown band must satisfy 0 < drawdownLow < drawdownHigh < 1');
  invariant(p.sellDecayMax > 0 && p.sellDecayMax <= 1,
    'sellDecayMax is a share of prior sell volume, in (0, 1]');
  invariant(p.minPrevSellSol > 0, 'minPrevSellSol must be positive');
  invariant(p.vwapWindow > 0 && p.flowWindow > 0, 'stat windows must be positive');
  invariant(p.reclaimOffLow >= 0 && p.reclaimOffLow < p.drawdownLow,
    'reclaimOffLow must be a small bounce off the low, below drawdownLow');
  invariant(p.flowMinSol > 0, 'flowMinSol must be positive');
  invariant(p.minBuyers >= 2, 'minBuyers must require more than one buyer');
  invariant(p.maxBuyerShare > 0 && p.maxBuyerShare <= 1,
    'maxBuyerShare is a share of buy volume, in (0, 1]');
  invariant(p.creatorSellBlockSlots >= 0, 'creatorSellBlockSlots cannot be negative');

  // Core sizing caps must nest: tranche + add fits one position, and one
  // position fits the total exposure budget.
  invariant(p.trancheSol > 0 && p.addSol > 0, 'core tranches must be positive');
  invariant(p.addStep > 0, 'addStep must be a positive confirmation move');
  invariant(p.trancheSol + p.addSol <= p.maxPositionSol,
    'trancheSol + addSol must fit within maxPositionSol');
  invariant(p.maxPositionSol <= p.maxExposureSol,
    'maxPositionSol must fit within maxExposureSol');
  invariant(p.maxCoreOpen >= 1, 'maxCoreOpen must allow at least one position');

  // Exit ladder must be ordered: stop inside the trail width, trail armed
  // before take-profit, graduation trail tighter than the normal trail.
  invariant(p.stopLoss > 0 && p.stopLoss < 1, 'stopLoss is a fraction in (0, 1)');
  invariant(p.trail > 0 && p.trail < p.trailArm,
    'trail width must be positive and below the trailArm gain');
  invariant(p.trailArm < p.tp1, 'trail must arm before the take-profit level');
  invariant(p.gradTrail > 0 && p.gradTrail < p.trail,
    'gradTrail must be tighter than the normal trail');
  invariant(p.gradRealSol > p.realMinSol && p.gradFlow60Sol > 0,
    'graduation ride needs a large reserve and positive inflow thresholds');
  invariant(p.staleSlots > 0 && p.staleSlots < p.maxHoldSlots,
    'stale stop must trigger before the hard max-hold stop');
  invariant(p.buySlippageBps >= 0 && p.buySlippageBps <= 10_000,
    'buySlippageBps must be within [0, 10000]');
  invariant(p.sellSlippageBps >= p.buySlippageBps && p.sellSlippageBps <= 10_000,
    'exits must tolerate at least as much slippage as entries, within [0, 10000]');

  // Probes: size above the counted bar, pacing target reachable and above
  // the distinct-coin minimum the sleeve exists to insure.
  invariant(p.probeSol >= 0.01, 'probeSol must clear the 0.01 SOL counted bar');
  invariant(p.probeSol < p.trancheSol, 'probes must stay smaller than a core tranche');
  invariant(p.targetCoinsCap >= 20, 'targetCoinsCap must cover the 20-coin minimum');
  invariant(p.pacingBase >= 0 && p.pacingBase <= p.targetCoinsCap,
    'pacingBase cannot exceed targetCoinsCap');
  invariant(p.pacingPerHour >= 0 && p.slotsPerHour > 0,
    'pacing rate needs a positive slots-per-hour divisor');
  invariant(p.probeRealMinSol > 0 && p.probeRealMinSol < p.realMinSol,
    'probes may use thinner curves than the core, but not empty ones');
  invariant(p.probeMinAgeSlots > 0 && p.probeMinAgeSlots < p.minAgeSlots,
    'probes may use younger curves than the core');
  invariant(p.probeMaxRange60 > 0, 'probeMaxRange60 must be positive');
  invariant(p.probeMaxStaleSlots > 0 && p.probeCooldownSlots >= 0,
    'probe staleness/cooldown slots must be sane');
  invariant(p.probeBuySlippageBps >= 0 && p.probeBuySlippageBps <= p.buySlippageBps,
    'quiet-curve probes must not accept more slippage than core entries');

  return p;
}

const LAMPORTS = 1_000_000_000;
const COUNTED_MIN_BUY = 10_000_000n; // 0.01 SOL round-trip bar
const SELL_FEE_SHARE = 0.0125; // 95 + 30 bps fallback, for liquidation estimates

interface TapeTrade {
  slot: number;
  price: number; // lamports per raw token unit, from virtual reserves
  sol: number;
  isBuy: boolean;
  user: string;
}

interface MintTape {
  trades: TapeTrade[];
  firstSeenSlot: number;
  lastCreatorSellSlot: number;
}

interface CoreMeta {
  entrySlot: number;
  firstPrice: number;
  peakRatio: number;
  tpDone: boolean;
  gradRide: boolean;
  adds: number;
}

interface WindowStats {
  flow90: number;
  flow60: number;
  buyers90: number;
  maxBuyerShare90: number;
  sellRecent90: number;
  sellPrev90: number;
  vwap: number;
  low300: number;
  high1800: number;
  range60: number;
  trades60: number;
}

export function createStrategy(p: Params = PARAMS) {
  // Fail fast on a parameter set whose bands/caps do not nest the way the
  // logic below assumes, rather than trading on silently broken thresholds.
  p = validateParams(p);
  const tapes = new Map<string, MintTape>();
  const core = new Map<string, CoreMeta>();
  const enteredCore = new Set<string>();
  const coreCooldownUntil = new Map<string, number>();
  const probeCooldownUntil = new Map<string, number>();
  const counted = new Set<string>();
  const largestBuyFill = new Map<string, bigint>();
  let probeMint: string | null = null;
  let probeHeld = false;
  let probesFilled = 0;
  let firstSlot = -1;
  let orderSeq = 0;

  function tapeFor(mint: string, slot: number): MintTape {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { trades: [], firstSeenSlot: slot, lastCreatorSellSlot: -1_000_000_000 };
      tapes.set(mint, t);
    }
    return t;
  }

  function stats(mint: string, now: number): WindowStats | null {
    const t = tapes.get(mint);
    if (t === undefined || t.trades.length === 0) return null;
    let flow90 = 0;
    let flow60 = 0;
    let sellRecent90 = 0;
    let sellPrev90 = 0;
    let vwapNum = 0;
    let vwapDen = 0;
    let low300 = Infinity;
    let high1800 = 0;
    let min60 = Infinity;
    let max60 = 0;
    let trades60 = 0;
    const buyerSol = new Map<string, number>();
    let buySol90 = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i];
      const age = now - tr.slot;
      if (age > 1800) break;
      if (tr.price > high1800) high1800 = tr.price;
      if (age <= 300 && tr.price < low300) low300 = tr.price;
      if (age <= p.vwapWindow) {
        vwapNum += tr.price * tr.sol;
        vwapDen += tr.sol;
      }
      if (age <= 60) {
        trades60++;
        if (tr.price < min60) min60 = tr.price;
        if (tr.price > max60) max60 = tr.price;
        flow60 += tr.isBuy ? tr.sol : -tr.sol;
      }
      if (age <= p.flowWindow) {
        flow90 += tr.isBuy ? tr.sol : -tr.sol;
        if (tr.isBuy) {
          buySol90 += tr.sol;
          buyerSol.set(tr.user, (buyerSol.get(tr.user) ?? 0) + tr.sol);
        } else {
          sellRecent90 += tr.sol;
        }
      } else if (age <= 2 * p.flowWindow && !tr.isBuy) {
        sellPrev90 += tr.sol;
      }
    }
    let maxBuyer = 0;
    for (const v of buyerSol.values()) if (v > maxBuyer) maxBuyer = v;
    return {
      flow90,
      flow60,
      buyers90: buyerSol.size,
      maxBuyerShare90: buySol90 > 0 ? maxBuyer / buySol90 : 1,
      sellRecent90,
      sellPrev90,
      vwap: vwapDen > 0 ? vwapNum / vwapDen : 0,
      low300,
      high1800,
      range60: trades60 > 0 && min60 > 0 ? max60 / min60 - 1 : Infinity,
      trades60,
    };
  }

  function priceOf(state: BotState, mint: string): number {
    const c = state.curves.get(mint);
    if (c === undefined || c.virtual_token_reserves === 0n) return 0;
    return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
  }

  function realSolOf(state: BotState, mint: string): number {
    const c = state.curves.get(mint);
    return c === undefined ? 0 : Number(c.real_quote_reserves) / LAMPORTS;
  }

  function pendingMints(state: BotState, side: 'buy' | 'sell'): Set<string> {
    const out = new Set<string>();
    for (const pend of state.pending.values()) {
      if (pend.order.side === side) out.add(pend.order.mint);
    }
    return out;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    if (firstSlot < 0) firstSlot = now;
    const orders: OrderInput[] = [];
    const boughtThisBatch = new Set<string>();
    const soldThisBatch = new Set<string>();
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // --- fold fills into sleeve bookkeeping ---
    for (const f of batch.fills) {
      const kind = f.client_id.slice(0, 2);
      if (f.status === 'filled' && f.side === 'buy') {
        const amt = BigInt(f.quote_lamports);
        if (amt > (largestBuyFill.get(f.mint) ?? 0n)) largestBuyFill.set(f.mint, amt);
        if (kind === 'pb' && f.mint === probeMint) {
          probeHeld = true;
          probesFilled++;
        }
      } else if (f.status === 'filled' && f.side === 'sell') {
        if ((largestBuyFill.get(f.mint) ?? 0n) >= COUNTED_MIN_BUY) counted.add(f.mint);
        if (kind === 'ps' && f.mint === probeMint) {
          probeMint = null;
          probeHeld = false;
        }
      } else if (f.status !== 'filled' && f.side === 'buy') {
        // rejected (nothing paid) or failed (tx fee paid): free the sleeve
        // slot and cool the mint down so we never retry-loop a moving curve.
        if (kind === 'pb' && f.mint === probeMint) {
          probeMint = null;
          probeHeld = false;
          probeCooldownUntil.set(f.mint, now + p.probeCooldownSlots);
        } else if (kind === 'cb') {
          enteredCore.delete(f.mint);
          core.delete(f.mint);
          coreCooldownUntil.set(f.mint, now + 120);
        } else if (kind === 'ca') {
          const meta = core.get(f.mint);
          if (meta !== undefined && meta.adds > 0) meta.adds--;
          coreCooldownUntil.set(f.mint, now + 120);
        }
      }
    }

    // --- ingest this batch's trades into tapes; note creator dumps ---
    const tradedThisBatch: string[] = [];
    const creatorDump = new Set<string>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        tapeFor(e.mint, e.slot);
      } else if (e.event === 'TradeEvent') {
        const t = tapeFor(e.mint, e.slot);
        const vt = Number(e.virtual_token_reserves);
        const price = vt > 0 ? Number(e.virtual_quote_reserves) / vt : 0;
        const sol = Number(e.quote_amount) / LAMPORTS;
        t.trades.push({ slot: e.slot, price, sol, isBuy: e.is_buy, user: e.user });
        if (t.trades.length > 4000) {
          t.trades = t.trades.filter((tr) => now - tr.slot <= 1900);
        }
        if (!e.is_buy && e.user === e.creator) {
          t.lastCreatorSellSlot = e.slot;
          const real = Number(e.real_quote_reserves) / LAMPORTS;
          if (real > 0 && sol > 0.02 * real) creatorDump.add(e.mint);
        }
        if (!tradedThisBatch.includes(e.mint)) tradedThisBatch.push(e.mint);
      }
    }

    // --- drop meta for core positions the harness closed (complete/flatten) ---
    const pendingBuys = pendingMints(state, 'buy');
    for (const mint of [...core.keys()]) {
      if (!state.positions.has(mint) && !pendingBuys.has(mint)) core.delete(mint);
    }
    if (probeMint !== null && probeHeld && !state.positions.has(probeMint) && !pendingBuys.has(probeMint)) {
      probeMint = null;
      probeHeld = false;
    }

    const pendingSells = pendingMints(state, 'sell');
    const freeCash = state.freeCashLamports();
    const txFee = state.txFeeLamports();

    function pushBuy(kind: string, mint: string, sol: number, slippageBps: number): boolean {
      if (orders.length >= maxOrders || boughtThisBatch.has(mint)) return false;
      const lamports = BigInt(Math.floor(sol * LAMPORTS));
      if (lamports <= 0n || lamports + txFee > freeCash) return false;
      if (lamports > state.maxBuyLamports(mint)) return false;
      orders.push({
        side: 'buy',
        client_id: `${kind}-${++orderSeq}`,
        mint,
        quote_lamports: lamports,
        max_slippage_bps: slippageBps,
      });
      boughtThisBatch.add(mint);
      return true;
    }

    function pushSell(kind: string, mint: string, tokens: bigint, slippageBps: number): boolean {
      if (orders.length >= maxOrders || soldThisBatch.has(mint) || tokens <= 0n) return false;
      orders.push({
        side: 'sell',
        client_id: `${kind}-${++orderSeq}`,
        mint,
        token_amount: tokens,
        max_slippage_bps: slippageBps,
      });
      soldThisBatch.add(mint);
      return true;
    }

    // --- 1. core exits ---
    const coreMints = [...core.keys()].sort();
    for (const mint of coreMints) {
      const meta = core.get(mint)!;
      const pos = state.positions.get(mint);
      if (pos === undefined || pendingSells.has(mint)) continue;
      const price = priceOf(state, mint);
      const costSol = Number(pos.cost_lamports) / LAMPORTS;
      const liqSol = (Number(pos.token_amount) * price * (1 - SELL_FEE_SHARE)) / LAMPORTS;
      const ratio = costSol > 0 ? liqSol / costSol : 0;
      if (ratio > meta.peakRatio) meta.peakRatio = ratio;
      const holdSlots = now - meta.entrySlot;
      const st = stats(mint, now);

      let sellAll = false;
      if (creatorDump.has(mint)) sellAll = true;
      else if (ratio <= 1 - p.stopLoss) sellAll = true;
      else if (holdSlots >= p.maxHoldSlots) sellAll = true;
      else if (holdSlots >= p.staleSlots && st !== null && st.flow90 <= 0 && ratio < 1.08) sellAll = true;
      else if (meta.peakRatio >= 1 + p.trailArm) {
        const width = meta.gradRide ? p.gradTrail : p.trail;
        if (ratio <= meta.peakRatio * (1 - width)) sellAll = true;
      }

      if (sellAll) {
        pushSell('cs', mint, pos.token_amount, p.sellSlippageBps);
        continue;
      }
      if (!meta.tpDone && ratio >= 1 + p.tp1) {
        const real = realSolOf(state, mint);
        if (real >= p.gradRealSol && st !== null && st.flow60 >= p.gradFlow60Sol) {
          // Market is pushing this curve toward completion: ride it with a
          // tighter trail instead of banking half.
          meta.tpDone = true;
          meta.gradRide = true;
        } else if (pushSell('cs', mint, pos.token_amount / 2n, p.sellSlippageBps)) {
          meta.tpDone = true;
        }
      }
    }

    // --- 2. probe exit: sell the whole probe at the first chance after fill ---
    if (probeMint !== null && probeHeld && !pendingSells.has(probeMint)) {
      const pos = state.positions.get(probeMint);
      if (pos !== undefined) pushSell('ps', probeMint, pos.token_amount, p.sellSlippageBps);
    }

    // --- exposure / slot accounting for buys ---
    let coreOpen = 0;
    let exposureSol = 0;
    for (const mint of core.keys()) {
      coreOpen++;
      const pos = state.positions.get(mint);
      if (pos !== undefined) exposureSol += Number(pos.cost_lamports) / LAMPORTS;
    }
    for (const pend of state.pending.values()) {
      if (pend.order.side === 'buy' && (pend.order.client_id.startsWith('cb-') || pend.order.client_id.startsWith('ca-'))) {
        exposureSol += Number(pend.order.quote_lamports) / LAMPORTS;
      }
    }
    const committed = state.committedPositionCount();

    // --- 3. confirmed adds to core positions ---
    for (const mint of coreMints) {
      const meta = core.get(mint);
      if (meta === undefined || meta.adds >= 1 || meta.tpDone) continue;
      const pos = state.positions.get(mint);
      if (pos === undefined || pendingBuys.has(mint) || soldThisBatch.has(mint)) continue;
      if ((coreCooldownUntil.get(mint) ?? 0) > now) continue;
      const price = priceOf(state, mint);
      if (meta.firstPrice <= 0 || price < meta.firstPrice * (1 + p.addStep)) continue;
      const st = stats(mint, now);
      if (st === null || st.flow90 < p.flowMinSol) continue;
      const costSol = Number(pos.cost_lamports) / LAMPORTS;
      const real = realSolOf(state, mint);
      const size = Math.min(
        p.addSol,
        0.009 * real,
        (0.9 * Number(state.maxBuyLamports(mint))) / LAMPORTS,
        p.maxPositionSol - costSol,
        p.maxExposureSol - exposureSol,
      );
      if (size < 0.05) continue;
      if (pushBuy('ca', mint, size, p.buySlippageBps)) {
        meta.adds++;
        exposureSol += size;
      }
    }

    // --- 4. new core entries from this batch's traded mints ---
    interface Candidate { mint: string; score: number; size: number; price: number }
    const candidates: Candidate[] = [];
    for (const mint of tradedThisBatch) {
      if (enteredCore.has(mint) || mint === probeMint) continue;
      if (state.positions.has(mint) || pendingBuys.has(mint)) continue;
      if ((coreCooldownUntil.get(mint) ?? 0) > now) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const tape = tapes.get(mint);
      const bornSlot = curve.created_slot ?? tape?.firstSeenSlot ?? now;
      if (now - bornSlot < p.minAgeSlots) continue;
      const real = realSolOf(state, mint);
      if (real < p.realMinSol || real > p.realMaxSol) continue;
      if (tape !== undefined && now - tape.lastCreatorSellSlot <= p.creatorSellBlockSlots) continue;
      const price = priceOf(state, mint);
      if (price <= 0) continue;
      const st = stats(mint, now);
      if (st === null || st.high1800 <= 0 || st.vwap <= 0) continue;
      const drawdown = 1 - price / st.high1800;
      if (drawdown < p.drawdownLow || drawdown > p.drawdownHigh) continue;
      if (st.sellPrev90 < p.minPrevSellSol) continue;
      if (st.sellRecent90 > p.sellDecayMax * st.sellPrev90) continue;
      if (price <= st.vwap) continue;
      if (st.low300 === Infinity || price < st.low300 * (1 + p.reclaimOffLow)) continue;
      if (st.flow90 < p.flowMinSol) continue;
      if (st.buyers90 < p.minBuyers || st.maxBuyerShare90 > p.maxBuyerShare) continue;
      const size = Math.min(
        p.trancheSol,
        0.009 * real,
        (0.9 * Number(state.maxBuyLamports(mint))) / LAMPORTS,
      );
      if (size < 0.05) continue;
      const score = st.flow90 / real + 0.01 * st.buyers90 - drawdown * 0.05;
      candidates.push({ mint, score, size, price });
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    for (const cand of candidates) {
      if (coreOpen >= p.maxCoreOpen) break;
      if (committed + (orders.filter((o) => o.side === 'buy').length) >= state.hello.caps.max_open_positions - 1) break;
      if (exposureSol + cand.size > p.maxExposureSol) continue;
      if (pushBuy('cb', cand.mint, cand.size, p.buySlippageBps)) {
        enteredCore.add(cand.mint);
        core.set(cand.mint, {
          entrySlot: now,
          firstPrice: cand.price,
          peakRatio: 1,
          tpDone: false,
          gradRide: false,
          adds: 0,
        });
        coreOpen++;
        exposureSol += cand.size;
      }
    }

    // --- 5. pacing probe buy ---
    const elapsed = now - firstSlot;
    const target = Math.min(
      p.targetCoinsCap,
      p.pacingBase + Math.floor((p.pacingPerHour * elapsed) / p.slotsPerHour),
    );
    const buysThisBatch = orders.filter((o) => o.side === 'buy').length;
    if (
      probeMint === null &&
      probesFilled < p.targetCoinsCap &&
      counted.size < target &&
      committed + buysThisBatch < state.hello.caps.max_open_positions
    ) {
      let bestMint: string | null = null;
      let bestScore = Infinity;
      for (const curve of state.curves.values()) {
        const mint = curve.mint;
        if (curve.complete || counted.has(mint) || core.has(mint)) continue;
        if (state.positions.has(mint) || pendingBuys.has(mint) || boughtThisBatch.has(mint)) continue;
        if ((probeCooldownUntil.get(mint) ?? 0) > now) continue;
        const tape = tapes.get(mint);
        if (tape === undefined || tape.trades.length === 0) continue;
        const bornSlot = curve.created_slot ?? tape.firstSeenSlot;
        if (now - bornSlot < p.probeMinAgeSlots) continue;
        const lastTrade = tape.trades[tape.trades.length - 1];
        const stale = now - lastTrade.slot;
        if (stale > p.probeMaxStaleSlots) continue;
        const real = Number(curve.real_quote_reserves) / LAMPORTS;
        if (real < p.probeRealMinSol) continue;
        const st = stats(mint, now);
        if (st === null || st.trades60 < 2 || st.range60 > p.probeMaxRange60) continue;
        // Estimated round-trip cost: quiet tape first, then depth (own
        // impact), then freshness. Lower is cheaper/safer.
        const score = st.range60 + (10 * p.probeSol) / real + 0.002 * stale;
        if (score < bestScore || (score === bestScore && bestMint !== null && mint < bestMint)) {
          bestScore = score;
          bestMint = mint;
        }
      }
      if (bestMint !== null && pushBuy('pb', bestMint, p.probeSol, p.probeBuySlippageBps)) {
        probeMint = bestMint;
        probeHeld = false;
      }
    }

    return orders;
  }

  return { onBatch };
}
