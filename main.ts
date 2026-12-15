// Pump.fun 6H Paper Sprint (Dec 14) bot: strict launch-momentum entries with
// probe pacing for the 20 round-trip guardrail, hard exits (take-profit,
// stop-loss, trailing, creator-sell, stale, max-hold). Deterministic: no
// randomness, decisions only from batch events and account state.
//
// Entry thesis: a fresh curve that already attracted several distinct
// non-creator buyers, with little selling, no creator dump, a modest dev
// buy, real reserves deep enough that the 1%-of-reserve order cap still
// allows a meaningful stake, and a price that has not already run away,
// has the best chance of continuing for the few percent needed to clear
// ~1.25% fees each side plus slippage. Everything else is skipped; small
// probe buys on looser coins exist only to keep the guardrail pace.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const STAKE = 0.08 * SOL;
const PROBE_STAKE = 0.02 * SOL;
const MIN_STAKE = 0.03 * SOL;
const BUY_SLIPPAGE_BPS = 1500;
const SELL_SLIPPAGE_BPS = 3000;

interface MintInfo {
  createdSlot: number;
  creator: string;
  firstPrice: number;
  buyers: Set<string>;
  buys: number;
  sells: number;
  creatorSold: boolean;
  devBuySol: number;
  lastTradeSlot: number;
  flow: { slot: number; sol: number; buy: boolean }[];
  probed: boolean;
  entered: boolean;
}

interface HeldInfo {
  entrySlot: number;
  peakRatio: number;
  probe: boolean;
}

const mints = new Map<string, MintInfo>();
const held = new Map<string, HeldInfo>();
const selling = new Set<string>();
const pendingProbe = new Set<string>();
let firstSlot = -1;
let roundTrips = 0;

function priceOf(vQuote: bigint, vToken: bigint): number {
  return vToken === 0n ? 0 : Number(vQuote) / Number(vToken);
}

function flowSol(info: MintInfo, slot: number, window: number, buy: boolean): number {
  let sum = 0;
  for (const f of info.flow) {
    if (f.buy === buy && slot - f.slot <= window) sum += f.sol;
  }
  return sum;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const orders: OrderInput[] = [];

    for (const f of batch.fills) {
      selling.delete(f.mint);
      if (f.status !== 'filled') {
        pendingProbe.delete(f.mint);
        continue;
      }
      if (f.side === 'buy') {
        held.set(f.mint, { entrySlot: slot, peakRatio: 1, probe: pendingProbe.has(f.mint) });
        pendingProbe.delete(f.mint);
      } else {
        held.delete(f.mint);
        if (!f.client_id.startsWith('_')) roundTrips += 1;
      }
    }

    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        mints.set(e.mint, {
          createdSlot: e.slot,
          creator: e.creator,
          firstPrice: 0,
          buyers: new Set(),
          buys: 0,
          sells: 0,
          creatorSold: false,
          devBuySol: 0,
          lastTradeSlot: e.slot,
          flow: [],
          probed: false,
          entered: false,
        });
      } else if (e.event === 'TradeEvent') {
        const info = mints.get(e.mint);
        if (!info) continue;
        const sol = Number(e.sol_amount) / SOL;
        info.lastTradeSlot = e.slot;
        info.flow.push({ slot: e.slot, sol, buy: e.is_buy });
        if (info.flow.length > 80) info.flow.splice(0, info.flow.length - 80);
        if (info.firstPrice === 0) {
          info.firstPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        }
        if (e.is_buy) {
          info.buys += 1;
          if (e.user !== info.creator) info.buyers.add(e.user);
          else info.devBuySol += sol;
        } else {
          info.sells += 1;
          if (e.user === info.creator) info.creatorSold = true;
        }
      }
    }

    // Exits first: free position slots before considering new entries.
    for (const [mint, pos] of state.positions) {
      const info = held.get(mint);
      const curve = state.curves.get(mint);
      if (!info || !curve || curve.complete || selling.has(mint)) continue;
      const mark = Number(pos.token_amount) * priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const ratio = pos.cost_lamports === 0n ? 1 : mark / Number(pos.cost_lamports);
      if (ratio > info.peakRatio) info.peakRatio = ratio;
      const mintInfo = mints.get(mint);
      const age = slot - info.entrySlot;
      const tp = info.probe ? 1.18 : 1.55;
      const sl = info.probe ? 0.85 : 0.8;
      const exit =
        ratio >= tp ||
        ratio <= sl ||
        (info.peakRatio >= 1.3 && ratio <= info.peakRatio * 0.82) ||
        (mintInfo?.creatorSold ?? false) ||
        (mintInfo !== undefined && slot - mintInfo.lastTradeSlot > 250) ||
        age > (info.probe ? 700 : 4000);
      if (exit && orders.length < state.hello.caps.max_orders_per_batch) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
        selling.add(mint);
      }
    }

    // Entries: strict momentum first, probes only for guardrail pacing.
    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount() + selling.size;
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();
    const elapsed = slot - firstSlot;
    const paceNeeded = roundTrips + held.size < 20 && elapsed > 12000 * (roundTrips + held.size + 1) / 4;
    const touched = new Set<string>();
    for (const e of batch.events) if (e.event === 'TradeEvent') touched.add(e.mint);

    for (const mint of touched) {
      if (slotsFree <= 0 || orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (held.has(mint) || selling.has(mint)) continue;
      const info = mints.get(mint);
      const curve = state.curves.get(mint);
      if (!info || !curve || curve.complete || info.entered) continue;
      const age = slot - info.createdSlot;
      const realSol = Number(curve.real_quote_reserves) / SOL;
      const cap = Number(state.maxBuyLamports(mint));
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const runup = info.firstPrice > 0 ? price / info.firstPrice : 99;
      const sellRatio = info.sells / Math.max(1, info.buys + info.sells);
      const buyFlow = flowSol(info, slot, 25, true);
      const sellFlow = flowSol(info, slot, 25, false);

      const strict =
        age >= 60 && age <= 900 &&
        info.buyers.size >= 12 &&
        sellRatio <= 0.3 &&
        !info.creatorSold &&
        info.devBuySol <= 2 &&
        realSol >= 10 && realSol <= 80 &&
        runup <= 1.8 &&
        buyFlow > sellFlow * 1.5 &&
        cap >= MIN_STAKE;
      const probe =
        !strict && paceNeeded && !info.probed &&
        age >= 2 && age <= 140 &&
        info.buyers.size >= 5 &&
        sellRatio <= 0.3 &&
        !info.creatorSold &&
        realSol >= 2 && realSol <= 80 &&
        runup <= 1.6 &&
        cap >= PROBE_STAKE;
      if (!strict && !probe) continue;

      const stake = Math.min(probe ? PROBE_STAKE : STAKE, cap);
      const amount = BigInt(Math.floor(stake));
      if (free < amount + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      free -= amount + tx;
      slotsFree -= 1;
      info.entered = true;
      if (probe) {
        info.probed = true;
        pendingProbe.add(mint);
      }
    }

    return orders;
  },
});
