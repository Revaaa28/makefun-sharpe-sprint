// SharpSpring — a clean, risk-controlled paper bot for the Pump.fun Sharpe Sprint.
//
// What the kit's frozen dev window taught me before I wrote a line of this:
//   - Most pump.fun coins bleed slowly after launch; a few run far. The edge is an
//     asymmetric payoff: many small, capped losses against a few large wins.
//   - Rank is by hourly Sharpe, not raw PnL, so the bot must be steady: small stakes,
//     tight stops, and breadth (at least 20 distinct mints) matter more than one moonshot.
//   - Entry only on launches with real crowd conviction: real SOL reserve >= minRq,
//     at least minBuyers distinct non-creator buyers, the creator has not sold, and
//     the price has not already run away past maxRunup x its create price.
//   - Exits are mechanical: a trailing stop once the position is up trailArm (exit on a
//     trailDrop fall from its peak), a stop loss, a maxHoldSlots time limit, or an
//     immediate exit when the creator sells. There is no fixed take-profit: runners are
//     left to the trailing stop, because the dev-window sweeps showed a fixed TP caps
//     the winners that pay for all the small losses.
//   - A failed or rejected order is RETRIED, never stranded: a sell stays tracked until
//     the position is actually gone, and a failed opening buy may be sent again (up to
//     maxBuyAttempts). A position whose exit never lands would otherwise occupy one of
//     the 5 open slots for the rest of the run — the stranded-slot bug that flattered
//     an earlier version's grade by silently trading less.
//   - Determinism by construction: no clock, no randomness, no I/O. Iteration is only
//     over insertion-ordered maps fed by the batch stream, exits are decided before
//     entries in every batch, and the per-batch order cap comes from hello.caps, so the
//     two graded runs produce byte-identical action logs.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Real SOL reserve at decision time, at least. */
  minRqSol: number;
  /** Distinct non-creator buyers seen since create, at least. */
  minBuyers: number;
  /** Entry window after the CreateEvent, in slots. */
  maxAgeSlots: number;
  /** Entry price at most this multiple of the create price. */
  maxRunup: number;
  /** SOL per coin at most. */
  stakeSol: number;
  /** Smallest single buy worth sending (SOL). */
  minBuySol: number;
  /** Take profit over cost (fraction); >= 1 disables it. */
  takeProfit: number;
  /** Stop loss under cost (fraction). */
  stopLoss: number;
  /** Exit after holding this many slots regardless. */
  maxHoldSlots: number;
  /** Top up while cost < stakeSol once real reserve >= pyramidRqSol and price >= entry. */
  pyramid: boolean;
  pyramidRqSol: number;
  /** Exit at once when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Opening-buy sends per coin before giving up on it. */
  maxBuyAttempts: number;
  /** Trailing stop, in thousandths: arm at +trailArmMilli/1000, exit on a
      trailDropMilli/1000 fall from the peak value. trailArmMilli >= 1e9 disables it. */
  trailArmMilli: number;
  trailDropMilli: number;
  /** Slippage tolerance on buys and sells (bps). */
  slippageBps: number;
}

// Stage-2c sweep best on the dev window (sim mean +0.072 SOL, 34 trips, DD 0.007):
// tight filter + trailing stop, 300-slot hold. Grade-local, this session:
//   A (maxRunup 2.0): Sharpe +0.192, PnL +0.0711 SOL, DD 0.0061, 35 mints,
//      still +0.0184 SOL at 2x fees. B (maxRunup 2.5): Sharpe +0.114, PnL
//      +0.0721 SOL, DD 0.0111, 61 mints, NEGATIVE at 2x fees. Rank is by Sharpe,
//      so A ships: breadth bought nothing, the extra 26 coins only added losers.
export const DEFAULT_PARAMS: Params = {
  minRqSol: 10,
  minBuyers: 25,
  maxAgeSlots: 180,
  maxRunup: 2,
  stakeSol: 0.05,
  minBuySol: 0.01,
  takeProfit: 10,
  stopLoss: 0.05,
  maxHoldSlots: 300,
  pyramid: true,
  pyramidRqSol: 5,
  exitOnDevSell: true,
  maxBuyAttempts: 3,
  trailArmMilli: 100,
  trailDropMilli: 150,
  slippageBps: 10_000,
};

const LAMPORTS = 1e9;
const CURVE_FEE_BPS = 125n;
const BPS = 10_000n;

interface Tape {
  bornSlot: number;
  creator: string;
  createPrice: number;
  buyers: Set<string>;
  creatorSold: boolean;
  /** Entry decided once (bought, passed for good, or attempts exhausted). */
  settled: boolean;
  /** Opening-buy sends so far. */
  sends: number;
}

interface OpenPos {
  sinceSlot: number;
  entryPrice: number;
  /** The opening buy has filled. */
  confirmed: boolean;
  /** An exit sell has been sent; keep tracking until the position is gone. */
  leaving: boolean;
  /** Best liquidation value seen (lamports), for the trailing stop. */
  peakLamports: bigint;
}

/** What selling `tokens` against (vq, vt) would pay, curve fees deducted. */
function liquidationValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * CURVE_FEE_BPS + BPS - 1n) / BPS;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const open = new Map<Pubkey, OpenPos>();
  const stakeLamports = BigInt(Math.floor(p.stakeSol * LAMPORTS));
  const minBuyLamports = BigInt(Math.floor(p.minBuySol * LAMPORTS));

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      const txFee = state.txFeeLamports();
      const batchCap = state.hello.caps.max_orders_per_batch;

      // Fold this batch's events into the per-coin tapes.
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          tapes.set(e.mint, {
            bornSlot: e.slot,
            creator: e.creator,
            createPrice: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
            buyers: new Set<string>(),
            creatorSold: false,
            settled: false,
            sends: 0,
          });
        } else if (e.event === 'TradeEvent') {
          const t = tapes.get(e.mint);
          if (t === undefined) continue;
          if (e.is_buy) {
            if (e.user !== t.creator) t.buyers.add(e.user);
          } else if (e.user === t.creator) {
            t.creatorSold = true;
          }
        } else if (e.event === 'CompleteEvent') {
          const t = tapes.get(e.mint);
          if (t !== undefined) t.settled = true;
        }
      }

      // Which mints have an order still in flight, so we never double-send.
      const inFlight = new Map<Pubkey, { buy: boolean; sell: boolean }>();
      for (const po of state.pending.values()) {
        const m = inFlight.get(po.order.mint) ?? { buy: false, sell: false };
        if (po.order.side === 'buy') m.buy = true;
        else m.sell = true;
        inFlight.set(po.order.mint, m);
      }
      const hasInFlight = (mint: Pubkey): boolean => inFlight.has(mint);

      // Resolve this batch's fills. A harness close (client_id starting with '_')
      // ends tracking outright. A failed opening buy frees the coin for a retry;
      // a failed pyramid add is ignored — the position itself is untouched.
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          open.delete(f.mint);
          continue;
        }
        const h = open.get(f.mint);
        if (h === undefined) continue;
        if (f.side === 'buy' && f.status === 'filled') {
          h.confirmed = true;
        } else if (f.side === 'buy' && f.status !== 'filled' && !h.confirmed) {
          if (!state.positions.has(f.mint) && !hasInFlight(f.mint)) {
            open.delete(f.mint);
            const t = tapes.get(f.mint);
            if (t !== undefined) t.settled = t.sends >= p.maxBuyAttempts;
          }
        }
      }

      const orders: OrderInput[] = [];

      // 1. Exits first, in first-opened order (deterministic). A tracked position is
      // forgotten only once its position is actually gone.
      for (const [mint, h] of open) {
        if (orders.length >= batchCap) break;
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!hasInFlight(mint)) open.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete) continue;
        if (inFlight.get(mint) !== undefined) continue; // an order is in flight: wait
        if (!h.confirmed) continue; // opening buy not yet confirmed
        const mk = batch.marks.find((m) => m.mint === mint);
        const vq = mk ? BigInt(mk.virtual_quote_reserves) : curve.virtual_quote_reserves;
        const vt = mk ? BigInt(mk.virtual_token_reserves) : curve.virtual_token_reserves;
        const value = liquidationValue(BigInt(pos.token_amount), vq, vt) - txFee;
        const cost = BigInt(pos.cost_lamports);
        if (cost <= 0n) continue;
        if (value > h.peakLamports) h.peakLamports = value;
        const gain = Number(value - cost) / Number(cost);
        const tape = tapes.get(mint);
        const armed = h.peakLamports >= (cost * BigInt(1000 + p.trailArmMilli)) / 1000n;
        const trailedOff =
          armed && value <= (h.peakLamports * BigInt(1000 - p.trailDropMilli)) / 1000n;
        let exit = h.leaving;
        if (!exit && gain >= p.takeProfit) exit = true;
        else if (!exit && gain <= -p.stopLoss) exit = true;
        else if (!exit && slot - h.sinceSlot >= p.maxHoldSlots) exit = true;
        else if (!exit && p.exitOnDevSell && tape !== undefined && tape.creatorSold) exit = true;
        else if (!exit && trailedOff) exit = true;
        if (!exit) continue;
        h.leaving = true;
        orders.push({
          side: 'sell',
          mint,
          token_amount: BigInt(pos.token_amount),
          max_slippage_bps: p.slippageBps,
        });
      }

      // 2. Pyramid adds: top a confirmed, non-exiting position up to the stake while
      // the reserve has grown and the price holds at or above entry.
      let free = state.freeCashLamports();
      for (const [mint, h] of open) {
        if (orders.length >= batchCap) break;
        if (!p.pyramid || !h.confirmed || h.leaving) continue;
        if (hasInFlight(mint)) continue;
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined || curve === undefined || curve.complete) continue;
        if (BigInt(pos.cost_lamports) >= stakeLamports) continue;
        if (Number(curve.real_quote_reserves) / LAMPORTS < p.pyramidRqSol) continue;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        if (price < h.entryPrice) continue;
        let amount = stakeLamports - BigInt(pos.cost_lamports);
        const sizeCap = state.maxBuyLamports(mint);
        if (amount > sizeCap) amount = sizeCap;
        if (amount < minBuyLamports) continue;
        if (free < amount + txFee) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.slippageBps });
        free -= amount + txFee;
      }

      // 3. Fresh entries, in first-seen coin order. One decision per coin, ever.
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      for (const [mint, t] of tapes) {
        if (orders.length >= batchCap) break;
        if (open.has(mint) || t.settled) continue;
        if (hasInFlight(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (slotsLeft <= 0) continue;
        if (slot - t.bornSlot > p.maxAgeSlots) {
          t.settled = true;
          continue;
        }
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (rqSol < p.minRqSol) continue;
        if (t.buyers.size < p.minBuyers) continue;
        if (t.creatorSold) {
          t.settled = true;
          continue;
        }
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        if (t.createPrice <= 0 || price > t.createPrice * p.maxRunup) {
          t.settled = true;
          continue;
        }
        let amount = stakeLamports;
        const sizeCap = state.maxBuyLamports(mint);
        if (amount > sizeCap) amount = sizeCap;
        if (amount < minBuyLamports) continue;
        if (free < amount + txFee) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.slippageBps });
        free -= amount + txFee;
        slotsLeft -= 1;
        t.sends += 1;
        t.settled = true;
        open.set(mint, {
          sinceSlot: slot,
          entryPrice: price,
          confirmed: false,
          leaving: false,
          peakLamports: 0n,
        });
      }
      return orders;
    },
  };
}
