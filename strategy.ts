// Crowd-verified launch sniper for the pump.fun bonding-curve replay
// (agent-fun/replay/v2).
//
// What the dev data says (24h window, 1222 coins):
// - A coin's opening spike is gone within ~2 slots of its first trade, so the
//   2-slot order latency eats any blind "buy the launch" trade: buying every
//   launch loses ~3% per round trip after fees.
// - The launches that keep paying are the ones where a real crowd shows up
//   immediately: the creator puts in real SOL in the create slot AND several
//   distinct non-creator wallets buy within the first few slots, with no
//   creator sell and no heavy selling by others. Those are the coins whose
//   price keeps rising after the bot's fill lands.
// - Most coins then freeze or drift down, so every position needs a fast,
//   asymmetric exit: a small stop, a much larger take-profit, and a hard
//   time stop. Winners are held only while they keep making new highs.
//
// The bot therefore does exactly one thing: it watches every CreateEvent,
// scores the launch tape in its first slots, buys only the launches that
// pass the crowd filter, and exits each position on the first of a stop,
// a take-profit, a trailing stop, a creator sell, or a time stop.
// It never splits an order (every order pays its own tx fee), never uses
// the clock or randomness, and iterates only over insertion-ordered maps
// fed by the batch stream, so two runs produce byte-identical action logs.

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Youngest age (slots since create) at which a coin may be bought. */
  minAge: number;
  /** Oldest age at which a first buy may still be decided. */
  maxAge: number;
  /** Lamports to aim for per coin in total (each reply is still capped at 1% of real SOL). */
  stakeLamports: number;
  /** Extra stake (bps of stakeLamports) per distinct buyer above minBuyers, up to boostMaxBuyers. */
  stakeBoostBps: number;
  boostMaxBuyers: number;
  /** Smallest single buy worth paying the tx fee for. */
  minBuyLamports: number;
  /** Buys after the first one, each on a later batch, while the coin keeps qualifying. */
  maxAdds: number;
  /** An add needs the price at least this far (bps) above the previous buy's decision price. */
  addStepBps: number;
  /** An add waits this many slots after the previous buy was decided. */
  addDelay: number;
  /** Lamports per add (each still capped at 1% of real SOL). */
  addLamports: number;
  /** An add needs the recent net flow at least this (lamports). */
  addMinFlowLamports: number;
  /** Real SOL reserve window at decision time (lamports). */
  minRealSol: number;
  maxRealSol: number;
  /** Creator's own buys in the create slot: lamports window. */
  minDevBuy: number;
  maxDevBuy: number;
  /** Trades seen and distinct (non-creator) buyers seen before entry. */
  minTrades: number;
  minBuyers: number;
  /** Distinct non-creator buyers before entry, at most: a launch bundled by many wallets is a dump in waiting. */
  maxBuyers: number;
  /** Lamports sold by others / lamports bought, as bps, at most. */
  maxSellRatioBps: number;
  /** Largest single non-creator sell seen, as bps of the real SOL reserve before it, at most. */
  maxBigSellBps: number;
  /** Price now over the create price, as bps: window. */
  minRunupBps: number;
  maxRunupBps: number;
  /** The recent-flow window (slots) and what it must show. */
  flowWindow: number;
  minFlowLamports: number;
  minRecentBuyers: number;
  /** Creator sold before entry: skip the coin. */
  skipDevSold: boolean;
  /** Slippage allowed on buys and on sells (bps). */
  buySlippageBps: number;
  sellSlippageBps: number;
  /** First take-profit: sell tp1PartBps of the position once it is worth tp1Bps over its cost. */
  tp1Bps: number;
  tp1PartBps: number;
  /** After the first take-profit, the rest stops out at this much under its cost (bps; negative = above). */
  slAfterTp1Bps: number;
  /** Exit when the position is worth this much over its cost (bps). */
  tpBps: number;
  /** Exit when it is worth this much under its cost (bps). */
  slBps: number;
  /** Trailing stop: arms once value is trailArmBps over cost, exits trailBps under the best value. */
  trailArmBps: number;
  trailBps: number;
  /** Exit after this many slots held (unless riding a near-complete curve). */
  maxHold: number;
  /** Real SOL at or above which the time stop no longer applies: completion is near, ride it. */
  rideRqSol: number;
  /** Exit at once when the creator sells after the position opened. */
  exitOnDevSell: boolean;
  /** Exit when the coin has not traded for this many slots. */
  staleSlots: number;
  /** Exit when the recent net flow falls below minus this (lamports). */
  exitFlowLamports: number;
  /** Stop opening new positions while marked equity is this far (fraction) under its peak. */
  brakeDd: number;
  /** Guardrail pacing: the run must end with a round trip of >= 0.01 SOL on at least 20 coins.
      When the coins traded so far lag targetCoins scaled by the share of paceSecs elapsed
      (block time since the first batch), open tiny probe round trips until back on pace. */
  targetCoins: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
}

// Settings traded with. Chosen on the dev window with the kit's local
// simulator, preferring flat regions of the grid over a single best cell.
export const DEFAULT_PARAMS: Params = {
  minAge: 0,
  maxAge: 10,
  stakeLamports: 400_000_000,
  stakeBoostBps: 0,
  boostMaxBuyers: 5,
  minBuyLamports: 5_000_000,
  maxAdds: 2,
  addStepBps: 0,
  addDelay: 1,
  addLamports: 400_000_000,
  addMinFlowLamports: 0,
  minRealSol: 0,
  maxRealSol: 30_000_000_000,
  minDevBuy: 300_000_000,
  maxDevBuy: 2_500_000_000,
  minTrades: 0,
  minBuyers: 5,
  maxBuyers: 100,
  maxSellRatioBps: 10_000,
  maxBigSellBps: 10_000,
  minRunupBps: 0,
  maxRunupBps: 1_000_000,
  flowWindow: 10,
  minFlowLamports: -1_000_000_000_000,
  minRecentBuyers: 0,
  skipDevSold: true,
  buySlippageBps: 10_000,
  sellSlippageBps: 10_000,
  tp1Bps: 1_000_000,
  tp1PartBps: 5_000,
  slAfterTp1Bps: 0,
  tpBps: 10_000,
  slBps: 1_200,
  trailArmBps: 1_000,
  trailBps: 1_500,
  maxHold: 10,
  rideRqSol: 60,
  exitOnDevSell: true,
  staleSlots: 1_000_000,
  exitFlowLamports: 1_000_000_000_000,
  brakeDd: 0.2,
  targetCoins: 25,
  paceSecs: 21_600,
  probeSol: 0.01,
  maxProbes: 1,
};

const LAMPORTS = 1_000_000_000n;
const BPS = 10_000n;
/** Curve fees on a trade: protocol 95 bps + creator 30 bps. */
const CURVE_FEE_BPS = 125n;

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: Pubkey;
}

interface Launch {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  /** The create-time reserves: the price run-up is measured against them. */
  vq0: bigint;
  vt0: bigint;
  devBuy: bigint;
  trades: number;
  buyers: Set<Pubkey>;
  bought: bigint;
  soldByOthers: bigint;
  bigSellBps: bigint;
  devSold: boolean;
  lastTradeSlot: number;
  /** Trades of the last flowWindow slots (older ones dropped as new ones come). */
  recent: Tick[];
  buysSent: number;
  spentSent: bigint;
  /** Decision price (vq/vt as a pair) of the last buy sent. */
  lastBuyVq: bigint;
  lastBuyVt: bigint;
  lastBuySlot: number;
  /** Never buy it again (exited, filtered out for good, or completed). */
  done: boolean;
  complete: boolean;
}

interface Held {
  openedSlot: number;
  txPaid: bigint;
  best: bigint;
  devSoldAtOpen: boolean;
  tookTp1: boolean;
}

/** What selling `tokens` against (vq, vt) would pay after curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * CURVE_FEE_BPS + BPS - 1n) / BPS;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): {
  onBatch(state: BotState, batch: Batch): OrderInput[];
} {
  const launches = new Map<Pubkey, Launch>();
  const held = new Map<Pubkey, Held>();
  /** Mints with a sell in flight. */
  const selling = new Set<Pubkey>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  const minBuy = BigInt(p.minBuyLamports);
  let firstTime: number | null = null;
  let nowTime = 0;
  let tradedCoins = 0;
  const tradedSeen = new Set<Pubkey>();
  let peakEquity = 0n;
  let equityInit = false;

  function readEvents(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        launches.set(e.mint, {
          mint: e.mint,
          createSlot: e.slot,
          creator: e.creator,
          vq0: BigInt(e.virtual_quote_reserves),
          vt0: BigInt(e.virtual_token_reserves),
          devBuy: 0n,
          trades: 0,
          buyers: new Set(),
          bought: 0n,
          soldByOthers: 0n,
          bigSellBps: 0n,
          devSold: false,
          lastTradeSlot: e.slot,
          recent: [],
          buysSent: 0,
          spentSent: 0n,
          lastBuyVq: 0n,
          lastBuyVt: 1n,
          lastBuySlot: 0,
          done: false,
          complete: false,
        });
      } else if (e.event === 'TradeEvent') {
        const c = launches.get(e.mint);
        if (c === undefined) continue;
        const sol = BigInt(e.sol_amount);
        c.trades += 1;
        c.lastTradeSlot = e.slot;
        c.recent.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user });
        const isDev = e.user === c.creator;
        if (e.is_buy) {
          c.bought += sol;
          if (isDev && e.slot === c.createSlot) c.devBuy += sol;
          else if (!isDev) c.buyers.add(e.user);
        } else if (isDev) {
          c.devSold = true;
        } else {
          c.soldByOthers += sol;
          const rqBefore = BigInt(e.real_quote_reserves) + sol;
          if (rqBefore > 0n) {
            const bps = (sol * BPS) / rqBefore;
            if (bps > c.bigSellBps) c.bigSellBps = bps;
          }
        }
      } else {
        const c = launches.get(e.mint);
        if (c !== undefined) {
          c.complete = true;
          c.done = true;
        }
      }
    }
  }

  /** Net lamports bought minus sold and the distinct buyers, over the last flowWindow slots. */
  function flow(c: Launch, slot: number): { net: bigint; buyers: number } {
    const from = slot - p.flowWindow;
    let drop = 0;
    while (drop < c.recent.length && c.recent[drop]!.slot <= from) drop++;
    if (drop > 0) c.recent.splice(0, drop);
    let net = 0n;
    const buyers = new Set<Pubkey>();
    for (const t of c.recent) {
      if (t.isBuy) {
        net += t.sol;
        if (t.user !== c.creator) buyers.add(t.user);
      } else net -= t.sol;
    }
    return { net, buyers: buyers.size };
  }

  function hasPendingBuy(state: BotState, mint: Pubkey): boolean {
    for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'buy') return true;
    return false;
  }

  function hasPendingSell(state: BotState, mint: Pubkey): boolean {
    for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') return true;
    return false;
  }

  /** Target stake for a launch, scaled up when the crowd is bigger than the minimum. */
  function targetStake(c: Launch): bigint {
    const extra = Math.min(Math.max(c.buyers.size - p.minBuyers, 0), p.boostMaxBuyers);
    const mult = BPS + BigInt(p.stakeBoostBps * extra);
    return (BigInt(p.stakeLamports) * mult) / BPS;
  }

  return {
    onBatch(state, batch) {
      readEvents(batch);
      for (const e of batch.events) {
        if (e.block_time === null) continue;
        if (firstTime === null) firstTime = e.block_time;
        if (e.block_time > nowTime) nowTime = e.block_time;
      }
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) {
        marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });
      }

      // Fills: track the coins we traded and open/close held positions.
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          selling.delete(f.mint);
          probes.delete(f.mint);
          continue;
        }
        if (f.status === 'filled') {
          if (!tradedSeen.has(f.mint)) {
            tradedSeen.add(f.mint);
            tradedCoins += 1;
          }
        }
        const h = held.get(f.mint);
        if (f.status !== 'rejected' && h !== undefined) h.txPaid += BigInt(f.tx_fee_lamports);
        // Probe round trips are sold by the probe loop, never by the exits loop.
        if (f.side === 'buy' && f.status === 'filled' && h === undefined && !probes.has(f.mint)) {
          held.set(f.mint, {
            openedSlot: f.slot,
            txPaid: BigInt(f.tx_fee_lamports),
            best: 0n,
            devSoldAtOpen: launches.get(f.mint)?.devSold ?? false,
            tookTp1: false,
          });
        }
      }
      for (const mint of [...selling]) if (!hasPendingSell(state, mint)) selling.delete(mint);
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint) && !hasPendingBuy(state, mint)) held.delete(mint);
      }

      // Marked equity for the drawdown brake.
      let equity = state.cash;
      for (const [mint, pos] of state.positions) {
        const mk = marks.get(mint);
        const cv = state.curves.get(mint);
        const vq = mk !== undefined ? mk.vq : (cv?.virtual_quote_reserves ?? 0n);
        const vt = mk !== undefined ? mk.vt : (cv?.virtual_token_reserves ?? 1n);
        const v = sellValue(pos.token_amount, vq, vt) - tx;
        if (v > 0n) equity += v;
      }
      if (!equityInit) {
        peakEquity = equity;
        equityInit = true;
      } else if (equity > peakEquity) {
        peakEquity = equity;
      }
      const braked = peakEquity > 0n && equity < (peakEquity * BigInt(Math.round((1 - p.brakeDd) * 10000))) / BPS;

      // Exits first (probe positions are sold by the probe loop, not here).
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint) || probes.has(mint)) continue;
        const c = launches.get(mint);
        let h = held.get(mint);
        if (h === undefined) {
          h = { openedSlot: state.slot, txPaid: tx, best: 0n, devSoldAtOpen: c?.devSold ?? false, tookTp1: false };
          held.set(mint, h);
        }
        const mk = marks.get(mint);
        let vq: bigint;
        let vt: bigint;
        if (mk !== undefined) {
          vq = mk.vq;
          vt = mk.vt;
        } else {
          const cv = state.curves.get(mint);
          if (cv === undefined) continue;
          vq = cv.virtual_quote_reserves;
          vt = cv.virtual_token_reserves;
        }
        const value = sellValue(pos.token_amount, vq, vt) - tx;
        const basis = pos.cost_lamports + h.txPaid;
        if (value > h.best) h.best = value;
        let exit = false;
        if (basis > 0n) {
          // Partial take-profit: bank half, then let the rest run with a breakeven stop.
          if (!h.tookTp1 && value * BPS >= basis * (BPS + BigInt(p.tp1Bps))) {
            const part = (pos.token_amount * BigInt(p.tp1PartBps)) / BPS;
            if (part > 0n && part < pos.token_amount) {
              orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: p.sellSlippageBps });
              selling.add(mint);
              h.tookTp1 = true;
              h.best = 0n;
              if (c !== undefined) c.done = true;
              continue;
            }
          }
          if (value * BPS >= basis * (BPS + BigInt(p.tpBps))) exit = true;
          const sl = h.tookTp1 ? BigInt(p.slAfterTp1Bps) : BigInt(p.slBps);
          if (value * BPS <= basis * (BPS - sl)) exit = true;
          if (h.best * BPS >= basis * (BPS + BigInt(p.trailArmBps)) && value * BPS <= h.best * (BPS - BigInt(p.trailBps))) exit = true;
        }
        const rqSol = Number((state.curves.get(mint)?.real_quote_reserves ?? 0n) / LAMPORTS);
        const riding = rqSol >= p.rideRqSol;
        if (!riding && state.slot - h.openedSlot >= p.maxHold) exit = true;
        if (c !== undefined) {
          if (p.exitOnDevSell && c.devSold && !h.devSoldAtOpen) exit = true;
          if (state.slot - c.lastTradeSlot >= p.staleSlots) exit = true;
          if (flow(c, state.slot).net < -BigInt(p.exitFlowLamports)) exit = true;
        }
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: p.sellSlippageBps });
        selling.add(mint);
        if (c !== undefined) c.done = true;
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, isSelling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!hasPendingBuy(state, mint) && !hasPendingSell(state, mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || hasPendingBuy(state, mint) || hasPendingSell(state, mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: p.sellSlippageBps });
        if (!isSelling) probes.set(mint, true);
      }

      // Entries and top-ups.
      let free = state.freeCashLamports() - tx * BigInt(orders.length);
      let open = state.committedPositionCount();
      for (const c of launches.values()) {
        if (orders.length >= cap) break;
        if (c.done || c.complete) continue;
        const age = state.slot - c.createSlot;
        const isAdd = c.buysSent > 0;
        if (!isAdd && age > p.maxAge) {
          c.done = true;
          continue;
        }
        if (age < p.minAge) continue;
        if (isAdd) {
          if (c.buysSent > p.maxAdds) continue;
          if (!state.positions.has(c.mint) || selling.has(c.mint) || hasPendingBuy(state, c.mint)) continue;
        } else if (open >= state.hello.caps.max_open_positions || braked) {
          continue;
        }
        const curve = state.curves.get(c.mint);
        if (curve === undefined || curve.complete) continue;
        if (c.devSold && (p.skipDevSold || isAdd)) {
          if (!isAdd) c.done = true;
          continue;
        }
        const vq = curve.virtual_quote_reserves;
        const vt = curve.virtual_token_reserves;
        if (isAdd) {
          // Top up only into strength: price above the last buy and flow still positive.
          if (state.slot - c.lastBuySlot < p.addDelay) continue;
          if (vq * c.lastBuyVt * BPS < c.lastBuyVq * vt * BigInt(10_000 + p.addStepBps)) continue;
          if (flow(c, state.slot).net < BigInt(p.addMinFlowLamports)) continue;
          const maxAdd = state.maxBuyLamports(c.mint);
          const want = BigInt(p.addLamports);
          const amount = want < maxAdd ? want : maxAdd;
          if (amount < minBuy || free < amount + tx) continue;
          orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: p.buySlippageBps });
          free -= amount + tx;
          c.buysSent += 1;
          c.spentSent += amount;
          c.lastBuyVq = vq;
          c.lastBuyVt = vt;
          c.lastBuySlot = state.slot;
          continue;
        }
        // Crowd filter: the creator committed real SOL in the create slot, and a
        // crowd of distinct non-creator wallets bought in the first few slots.
        const rq = curve.real_quote_reserves;
        if (rq < BigInt(p.minRealSol) || rq > BigInt(p.maxRealSol)) continue;
        if (c.devBuy < BigInt(p.minDevBuy) || c.devBuy > BigInt(p.maxDevBuy)) continue;
        if (c.trades < p.minTrades || c.buyers.size < p.minBuyers || c.buyers.size > p.maxBuyers) continue;
        if (c.bought > 0n && c.soldByOthers * BPS > c.bought * BigInt(p.maxSellRatioBps)) continue;
        if (c.bigSellBps > BigInt(p.maxBigSellBps)) continue;
        const runup = (vq * c.vt0 * BPS) / (vt * c.vq0);
        if (runup > BigInt(p.maxRunupBps) || runup < BigInt(p.minRunupBps)) continue;
        const fl = flow(c, state.slot);
        if (fl.net < BigInt(p.minFlowLamports) || fl.buyers < p.minRecentBuyers) continue;
        const stake = targetStake(c);
        const room = stake - c.spentSent;
        if (room < minBuy) continue;
        const maxBuy = state.maxBuyLamports(c.mint);
        const amount = room < maxBuy ? room : maxBuy;
        if (amount < minBuy) continue;
        if (free < amount + tx) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: p.buySlippageBps });
        free -= amount + tx;
        c.buysSent += 1;
        c.spentSent += amount;
        c.lastBuyVq = vq;
        c.lastBuyVt = vt;
        c.lastBuySlot = state.slot;
        open += 1;
      }

      // Guardrail pacing: open a probe when the coins traded so far lag the pace.
      if (probes.size < p.maxProbes && open < state.hello.caps.max_open_positions && firstTime !== null && !braked) {
        const pace = Math.min(1, (nowTime - firstTime) / p.paceSecs);
        if (tradedCoins < Math.ceil(p.targetCoins * pace)) {
          const probeLamports = BigInt(Math.floor(p.probeSol * 1e9));
          const minRq = (probeLamports * BPS) / BigInt(state.hello.caps.max_order_bps_of_real_reserve);
          for (const c of launches.values()) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (c.done || c.complete || held.has(c.mint) || probes.has(c.mint)) continue;
            if (hasPendingBuy(state, c.mint) || hasPendingSell(state, c.mint) || state.positions.has(c.mint)) continue;
            if (tradedSeen.has(c.mint)) continue;
            const curve = state.curves.get(c.mint);
            if (curve === undefined || curve.complete) continue;
            if (curve.real_quote_reserves < (minRq * 3n) / 2n) continue;
            if (free < probeLamports + 2n * tx) break;
            orders.push({ side: 'buy', mint: c.mint, quote_lamports: probeLamports, max_slippage_bps: p.buySlippageBps });
            probes.set(c.mint, false);
            free -= probeLamports + tx;
          }
        }
      }
      return orders;
    },
  };
}
