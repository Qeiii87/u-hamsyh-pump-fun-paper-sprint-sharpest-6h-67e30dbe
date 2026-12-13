// Breakout rider for the pump.fun 6h paper sprint.
//
// Idea, in one paragraph: most new pump.fun curves die fast, but the ones that
// catch a bid run up hard and quickly. This bot buys a coin only after its
// price has already risen a clear step over its last few trades (a breakout,
// not a guess at the bottom), only once the curve has at least 20 trades
// behind it and only while most of those recent trades are buys, risks a
// fixed small stake per coin, and exits on a take-profit, a stop-loss, a
// trailing give-back, or a maximum hold time -- whichever comes first. One buy per coin, ever: with ~50 new mints an hour
// there is no need to re-trade a coin that already had its chance.
//
// Everything here is a pure function of the replay (slots, reserves, fills):
// no clock, no environment, no randomness, so two runs agree byte for byte.
//
// Price of a mint = virtual SOL reserves / virtual token reserves, the
// bonding-curve price the harness itself uses for marks.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  /** Trades of lookback for the breakout measure. */
  lookbackTrades: number;
  /** Minimum rise over the lookback (fraction, e.g. 0.10 = +10%) to buy. */
  entryRise: number;
  /** Minimum trades seen on a curve before it can be bought. */
  minTrades: number;
  /** SOL staked per coin (before the 1%-of-real-reserve size cap). */
  stakeSol: number;
  /** Smallest buy we bother with (must clear the 0.01 SOL round-trip bar). */
  minBuySol: number;
  /** Sell everything at this unrealised return (fraction). */
  takeProfit: number;
  /** Sell everything at this unrealised loss (fraction, negative). */
  stopLoss: number;
  /** Peak return that arms the trailing exit. */
  trailArm: number;
  /** Sell when the return has fallen this far below its peak. */
  trailDrop: number;
  /** Sell a position older than this many slots. */
  maxHoldSlots: number;
  /** Slippage tolerance on every order, in basis points. */
  slippageBps: number;
  /** A coin whose last trade is older than this is too stale to enter. */
  staleSlots: number;
}

export const DEFAULT_PARAMS: Params = {
  lookbackTrades: 12,
  entryRise: 0.1,
  minTrades: 20,
  stakeSol: 0.2,
  minBuySol: 0.02,
  takeProfit: 0.2,
  stopLoss: -0.08,
  trailArm: 0.06,
  trailDrop: 0.05,
  maxHoldSlots: 15000,
  slippageBps: 1000,
  staleSlots: 100,
};

interface CoinTrack {
  /** Recent trade prices, oldest first, capped at 64 entries. */
  prices: number[];
  /** 1 when the matching trade was a buy, 0 when a sell. */
  buys: number[];
  /** Slot of the coin's most recent trade. */
  lastTradeSlot: number;
}

interface HeldTrack {
  /** Cost per token at entry, in lamports (fees included). */
  entryPrice: number;
  /** Slot the position was first seen held. */
  entrySlot: number;
  /** Best unrealised return seen since entry. */
  peak: number;
}

function curvePrice(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

export function createStrategy(params: Params = DEFAULT_PARAMS) {
  const coins = new Map<string, CoinTrack>();
  const held = new Map<string, HeldTrack>();
  const bought = new Set<string>();

  function track(mint: string): CoinTrack {
    let t = coins.get(mint);
    if (t === undefined) {
      t = { prices: [], buys: [], lastTradeSlot: -1 };
      coins.set(mint, t);
    }
    return t;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    const caps = state.hello.caps;
    const tx = state.txFeeLamports();
    const stake = BigInt(Math.round(params.stakeSol * 1e9));
    const minBuy = BigInt(Math.round(params.minBuySol * 1e9));

    // Fold this batch's events into the per-coin price histories.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        track(e.mint);
      } else if (e.event === 'TradeEvent') {
        const t = track(e.mint);
        const price = curvePrice(
          BigInt(e.virtual_quote_reserves),
          BigInt(e.virtual_token_reserves),
        );
        if (price > 0) {
          t.prices.push(price);
          t.buys.push(e.is_buy ? 1 : 0);
          if (t.prices.length > 64) t.prices.shift();
          if (t.buys.length > 64) t.buys.shift();
        }
        t.lastTradeSlot = e.slot;
      } else {
        // CompleteEvent: the curve is done; forget its history.
        coins.delete(e.mint);
      }
    }

    // Drop exit bookkeeping for positions the harness already closed.
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) held.delete(mint);
    }

    // ---- Exits first: manage what we hold before spending more. ----
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      // Never stack two sells on one coin.
      let sellPending = false;
      for (const p of state.pending.values()) {
        if (p.order.mint === mint && p.order.side === 'sell') {
          sellPending = true;
          break;
        }
      }
      if (sellPending) continue;
      const mark = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (mark <= 0) continue;
      let h = held.get(mint);
      if (h === undefined) {
        h = {
          entryPrice: Number(pos.cost_lamports) / Number(pos.token_amount),
          entrySlot: state.slot,
          peak: 0,
        };
        held.set(mint, h);
      }
      const ret = mark / h.entryPrice - 1;
      if (ret > h.peak) h.peak = ret;
      const agedOut = state.slot - h.entrySlot > params.maxHoldSlots;
      const trailing =
        h.peak >= params.trailArm && ret <= h.peak - params.trailDrop;
      if (
        ret >= params.takeProfit ||
        ret <= params.stopLoss ||
        trailing ||
        agedOut
      ) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: params.slippageBps,
        });
      }
    }

    // ---- Entries: one breakout buy per coin, in event order. ----
    let free = state.freeCashLamports();
    let slots = caps.max_open_positions - state.committedPositionCount();
    for (const e of batch.events) {
      if (orders.length >= caps.max_orders_per_batch) break;
      if (e.event !== 'TradeEvent') continue;
      const mint = e.mint;
      if (bought.has(mint)) continue;
      if (state.positions.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (curve.trades < params.minTrades) continue;
      const t = coins.get(mint);
      if (t === undefined) continue;
      if (batch.slot - t.lastTradeSlot > params.staleSlots) continue;
      if (t.prices.length <= params.lookbackTrades) continue;
      const now = t.prices[t.prices.length - 1];
      const then = t.prices[t.prices.length - 1 - params.lookbackTrades];
      if (then <= 0 || now <= 0) continue;
      const rise = now / then - 1;
      if (rise < params.entryRise) continue;
      // Only ride a rise the crowd is actually buying into: most of the
      // lookback window's trades must be buys, not sells into strength.
      let recentBuys = 0;
      const buyWindow = t.buys.slice(t.buys.length - params.lookbackTrades - 1);
      for (const b of buyWindow) recentBuys += b;
      if (recentBuys < 8) continue;
      // Do not chase a coin that already dumped off its recent high.
      let high = 0;
      const window = t.prices.slice(t.prices.length - params.lookbackTrades - 1);
      for (const p of window) if (p > high) high = p;
      if (now < 0.95 * high) continue;
      const cap = state.maxBuyLamports(mint);
      if (cap < minBuy) continue;
      const amount = cap < stake ? cap : stake;
      if (slots <= 0 || free < amount + tx) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: amount,
        max_slippage_bps: params.slippageBps,
      });
      bought.add(mint);
      free -= amount + tx;
      slots -= 1;
    }
    return orders;
  }

  return { onBatch };
}
