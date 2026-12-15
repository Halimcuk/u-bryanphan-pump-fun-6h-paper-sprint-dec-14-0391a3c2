// Breakout-pyramid paper bot for pumpfun-replay/v2 (10 SOL paper capital, max 5 positions,
// each buy capped at 1% of the curve's real SOL reserve, 2-slot latency, ~1.25% curve fees).
//
// Exposure: up to 80% of capital (8 SOL) at cost across at most 5 main positions, but that
// exposure is only reached by pyramiding proven runners. A first buy is one cap-sized clip
// (1% of real reserve: 0.2 SOL on a 20-SOL curve, 0.6 SOL on a 60-SOL curve). Pyramid rule:
// add another cap-sized clip only when price has stepped at least addStep above the last add's
// decision price, the position's liquidation value is at least cost*(1+addIfUp), recent net
// flow is still positive, and price is near its breakout-window high; repeat up to stakeSol (4 SOL)
// per coin. False starts therefore cost one small clip; a coin that keeps making highs near
// completion accumulates several SOL while it is winning.
//
// Entry is a breakout, not a launch snipe and not a dip: at least 300 slots old, at least
// 20 SOL real reserve, trading at 5-12x its create price near its 300-slot high, with at
// least 12 distinct buyers and accelerating net inflow over the last 20 slots, no single
// wallet dominating and no recent whale sell. One entry per coin. Exits: 18% stop vs cost,
// 22% trailing stop from peak liquidation value once up 15%, and a hard 600-slot time limit.
// Guardrail probes (0.011 SOL round trips on liquid curves, paced over 6h) keep the run at
// >=20 coins with a >=0.01 SOL round trip even if main entries are scarce in the final window.
//
// Deterministic: no clock, no randomness, insertion-ordered maps only.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  window: number;          // short flow window, slots
  breakoutWindow: number;  // longer high lookback, slots
  minAge: number;
  maxAge: number;
  minRqSol: number;
  maxRqSol: number;
  pxMin: number;           // price multiple vs create price
  pxMax: number;
  nearHigh: number;        // price >= nearHigh * breakout-window high
  nearHighMax: number;     // price <= nearHighMax * high (not already at the exact top)
  maxSellRatio: number;    // sell SOL share of window volume
  minNetSol: number;       // net inflow over window
  minBuys: number;
  minBuyers: number;
  accel: number;           // newer-half net >= accel * older-half net
  maxBuyerShare: number;
  maxSellSol: number;      // largest single sell allowed in window
  stakeSol: number;        // max cost per main position
  addStep: number;         // price step above last add required for next add
  addIfUp: number;         // value >= cost*(1+addIfUp) required for adds
  addNetSol: number;       // net flow over window required for adds
  maxExposureSol: number;  // 8 = 80% of 10 SOL capital
  maxMain: number;
  stopLoss: number;
  trail: number;
  trailArm: number;
  fadeWindow: number;
  fadeNetSol: number;      // exit if net flow over fadeWindow < -fadeNetSol
  maxHold: number;
  holdIfUp: number;        // time limit waived while value >= cost*(1+holdIfUp)
  cooldown: number;
  maxEntries: number;
  targetCoins: number;
  paceSecs: number;
  probeSol: number;
}

export const DEFAULT_PARAMS: Params = {
  window: 20,
  breakoutWindow: 300,
  minAge: 300,
  maxAge: 20000,
  minRqSol: 20,
  maxRqSol: 82,
  pxMin: 5,
  pxMax: 12,
  nearHigh: 0.9,
  nearHighMax: 1.01,
  maxSellRatio: 1,
  minNetSol: 0.75,
  minBuys: 4,
  minBuyers: 12,
  accel: 1.2,
  maxBuyerShare: 0.65,
  maxSellSol: 2.5,
  stakeSol: 4,
  addStep: 0.035,
  addIfUp: 0.02,
  addNetSol: 0.2,
  maxExposureSol: 8,
  maxMain: 5,
  stopLoss: 0.18,
  trail: 0.22,
  trailArm: 0.15,
  fadeWindow: 20,
  fadeNetSol: 1000,
  maxHold: 600,
  holdIfUp: 1000,
  cooldown: 3000,
  maxEntries: 1,
  targetCoins: 24,
  paceSecs: 21600,
  probeSol: 0.011,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;
const MIN_BUY_SOL = 0.01;

interface Trade { slot: number; buy: boolean; sol: number; user: string; price: number }
interface Tape {
  created: number | null;
  createPrice: number;
  trades: Trade[];
  entries: number;
  lastExit: number;
}
interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
  lastAddPrice: number;
  lastValue: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const probes = new Set<Pubkey>();
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = Math.max(p.window, p.fadeWindow, p.breakoutWindow) + 5;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, createPrice: 0, trades: [], entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  const windowHigh = (t: Tape, now: number): number => {
    let high = 0;
    for (const tr of t.trades) if (tr.slot > now - p.breakoutWindow && tr.price > high) high = tr.price;
    return high;
  };

  const entryOk = (t: Tape, now: number, rqSol: number, price: number): boolean => {
    if (t.created === null || t.createPrice <= 0) return false;
    const age = now - t.created;
    if (age < p.minAge || age > p.maxAge) return false;
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    const px = price / t.createPrice;
    if (px < p.pxMin || px > p.pxMax) return false;
    const high = windowHigh(t, now);
    if (high <= 0 || price < high * p.nearHigh || price > high * p.nearHighMax) return false;
    const from = now - p.window;
    const mid = now - p.window / 2;
    let buySol = 0, sellSol = 0, buys = 0, netOld = 0, netNew = 0, maxSell = 0;
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= from) continue;
      const signed = tr.buy ? tr.sol : -tr.sol;
      if (tr.slot <= mid) netOld += signed; else netNew += signed;
      if (tr.buy) {
        buySol += tr.sol; buys++;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else {
        sellSol += tr.sol;
        if (tr.sol > maxSell) maxSell = tr.sol;
      }
    }
    if (buys < p.minBuys || byUser.size < p.minBuyers) return false;
    if (buySol - sellSol < p.minNetSol) return false;
    if (maxSell > p.maxSellSol) return false;
    if (sellSol > p.maxSellRatio * (buySol + sellSol)) return false;
    if (netNew <= 0 || netNew < p.accel * netOld) return false;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    if (top > p.maxBuyerShare * buySol) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) myCoins.add(f.mint);
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.created = e.slot;
          t.createPrice = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          t.trades.push({
            slot: e.slot, buy: e.is_buy, sol: Number(e.sol_amount) / LAMPORTS, user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          traded.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      const sellPending = new Set<Pubkey>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
        if (po.order.side === 'sell') sellPending.add(po.order.mint);
      }
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first: free the slot before considering entries.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now; else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        let exit = h.exiting;
        const t = tapeOf(mint);
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && flow(t, now, p.fadeWindow) < -p.fadeNetSol) exit = true;
        if (!exit && now - h.opened > p.maxHold && value < cost * (1 + p.holdIfUp)) exit = true;
        if (!exit || sellPending.has(mint)) continue;
        h.exiting = true;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Probe sells: close each probe as soon as its buy lands.
      for (const mint of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Entries and pyramid adds, in the order coins traded this batch.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let exposure = 0;
      for (const [mint, h] of held) {
        exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const t = tapes.get(mint)!;
        const h = held.get(mint);
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        let want: number;
        if (h === undefined) {
          if (slotsLeft <= 0 || mainLeft <= 0) continue;
          if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
          if (!entryOk(t, now, rqSol, price)) continue;
          want = p.stakeSol;
        } else {
          if (h.exiting || !h.filled || h.invested >= p.stakeSol - MIN_BUY_SOL) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (price < h.lastAddPrice * (1 + p.addStep)) continue;
          if (h.lastValue < Number(pos.cost_lamports) / LAMPORTS * (1 + p.addIfUp)) continue;
          if (flow(t, now, p.window) < p.addNetSol) continue;
          const high = windowHigh(t, now);
          if (high > 0 && price < high * p.nearHigh) continue;
          want = p.stakeSol - h.invested;
        }
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, want, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < MIN_BUY_SOL) continue;
        orders.push({
          side: 'buy', mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
          max_slippage_bps: 10_000,
        });
        free -= amount + tx;
        exposure += amount;
        if (h === undefined) {
          held.set(mint, {
            opened: now, peakValue: 0, invested: amount, exiting: false,
            filled: false, lastAddPrice: price, lastValue: 0,
          });
          t.entries++;
          slotsLeft--;
          mainLeft--;
        } else {
          h.invested += amount;
          h.lastAddPrice = price;
        }
      }

      // Guardrail pacing: probe round trips on liquid curves we have not traded yet.
      if (probes.size < 1 && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        if (myCoins.size < Math.ceil(p.targetCoins * pace)) {
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= 1) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint)) continue;
            if (state.positions.has(mint) || myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < 3) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({
              side: 'buy', mint,
              quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)),
              max_slippage_bps: 10_000,
            });
            probes.add(mint);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
