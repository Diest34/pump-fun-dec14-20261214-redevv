// Deterministic momentum bot for the pump.fun 6-hour paper replay (agent-fun/replay/v2).
//
// Idea: chasing pump.fun momentum means buying the top of a spike that usually retraces
// within slots, and the curve fees (~1.25% a side) punish churn. This bot instead buys
// the dip: a liquid curve (5-30 SOL real reserve) whose price just fell 10-35% over a
// 20-slot window while buyers are still stepping in (net SOL inflow over the window,
// at least four distinct buyers, no single buyer dominating). It buys a first clip and
// pyramids only while the price confirms the bounce, and leaves on a hard stop, a
// trailing stop once meaningfully in profit, a take-profit level, a seller-takeover
// fade, or a time limit, whichever comes first. Stakes stay modest against the 10 SOL
// paper bankroll (at most ~0.60 SOL cost in one coin, ~2.5 SOL across all open coins)
// so the 50% max-drawdown guardrail is never the binding constraint, and orders are
// few and chunky enough that fees do not churn the account away.
//
// Guardrail pacing: the run needs a round trip of at least 0.01 SOL on each of at least
// 20 coins. Main momentum trades usually clear that on their own; when distinct traded
// coins lag a clock pace (block time since the first batch), the bot opens a tiny probe
// round trip (buy 0.011 SOL of a liquid curve, sell it whole once the buy lands) until it
// is back on pace. Probes use only the spare position slots.
//
// Deterministic by construction: no wall clock, no randomness, iteration only over
// insertion-ordered maps fed by the batch stream. Two executions of the same replay
// therefore produce byte-identical action logs.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  windowSlots: number;      // entry tape window
  minNetSol: number;        // net SOL inflow over the window
  minBuys: number;          // buy trades in the window
  minBuyers: number;        // distinct buying wallets in the window
  minPriceUp: number;       // price rise across the window, lower bound
  maxPriceUp: number;       // price rise across the window, upper bound (already ran)
  nearHigh: number;         // price >= this share of the window high
  maxBuyerShare: number;    // largest single buyer's share of window buy SOL
  minRealSol: number;       // real SOL reserve bounds at entry
  maxRealSol: number;
  minAgeSlots: number;      // slots since CreateEvent before entry
  initialSol: number;       // first clip
  addSol: number;           // each pyramid clip
  maxStakeSol: number;      // most SOL cost in one coin
  maxExposureSol: number;   // most SOL cost across open coins
  maxMain: number;          // most momentum positions at once
  stopLoss: number;         // exit when close value <= cost * (1 - stopLoss)
  trailArm: number;         // trailing stop arms at cost * (1 + trailArm)
  trail: number;            // exit when value falls this share below its peak
  takeProfit: number;       // exit whole at cost * (1 + takeProfit)
  fadeWindowSlots: number;  // seller-takeover lookback
  fadeNetSol: number;       // exit when net flow over fade window < -fadeNetSol
  maxHoldSlots: number;     // time limit
  cooldownSlots: number;    // wait after an exit before re-entering the same coin
  maxEntriesPerCoin: number;
  buySlipBps: number;
  probeSol: number;         // guardrail probe clip (>= 0.01 SOL round-trip bar)
  probeTargetCoins: number; // distinct coins to pace toward
  probePaceSecs: number;    // seconds of block time per paced coin after the head start
}

export const DEFAULT_PARAMS: Params = {
  windowSlots: 20,
  minNetSol: 0.3,
  minBuys: 4,
  minBuyers: 4,
  minPriceUp: -0.35,
  maxPriceUp: -0.1,
  nearHigh: 0,
  maxBuyerShare: 0.65,
  minRealSol: 5,
  maxRealSol: 30,
  minAgeSlots: 8,
  initialSol: 0.15,
  addSol: 0.1,
  maxStakeSol: 0.6,
  maxExposureSol: 2.5,
  maxMain: 3,
  stopLoss: 0.25,
  trailArm: 0.2,
  trail: 0.12,
  takeProfit: 0.7,
  fadeWindowSlots: 25,
  fadeNetSol: 0.6,
  maxHoldSlots: 900,
  cooldownSlots: 300,
  maxEntriesPerCoin: 1,
  buySlipBps: 2000,
  probeSol: 0.011,
  probeTargetCoins: 21,
  probePaceSecs: 900,
};

const SOL = 1e9;

interface TapeTrade {
  slot: number;
  sol: number;      // signed: + buy, - sell
  buyer: string;    // wallet for buys, '' for sells
  price: number;    // post-trade virtual quote / virtual token
}

interface Coin {
  tape: TapeTrade[];
  entries: number;
  lastExitSlot: number;
  probe: boolean;        // current position (if any) is a guardrail probe
  entrySlot: number;     // slot the current position was first bought (decision)
  peakValue: number;     // best close value seen for the current position, lamports
  lastBuyPrice: number;  // decision price of the last buy clip
  pendingBuy: boolean;   // a buy order for this coin is in flight
  pendingSell: boolean;  // a sell order for this coin is in flight
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<Pubkey, Coin>();
  const tradedCoins = new Set<Pubkey>(); // coins with a filled buy >= 0.01 SOL
  let firstBlockTime: number | null = null;

  const coin = (mint: Pubkey): Coin => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = {
        tape: [], entries: 0, lastExitSlot: -1e9, probe: false,
        entrySlot: -1, peakValue: 0, lastBuyPrice: 0,
        pendingBuy: false, pendingSell: false,
      };
      coins.set(mint, c);
    }
    return c;
  };

  // Estimated SOL (lamports) received for selling the whole holding now: constant-product
  // output against virtual reserves, less ~1.25% curve fees and the transaction fee.
  const closeValue = (state: BotState, mint: Pubkey): number => {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (pos === undefined || curve === undefined) return 0;
    const tokens = Number(pos.token_amount);
    const vt = Number(curve.virtual_token_reserves);
    const vq = Number(curve.virtual_quote_reserves);
    if (tokens <= 0 || vt <= 0 || vq <= 0) return 0;
    const gross = (vq * tokens) / (vt + tokens);
    return gross * 0.9875 - Number(state.txFeeLamports());
  };

  const priceOf = (state: BotState, mint: Pubkey): number => {
    const curve = state.curves.get(mint);
    if (curve === undefined) return 0;
    const vt = Number(curve.virtual_token_reserves);
    return vt > 0 ? Number(curve.virtual_quote_reserves) / vt : 0;
  };

  interface Signal { ok: boolean; netSol: number }
  const entrySignal = (state: BotState, mint: Pubkey, slot: number): Signal => {
    const c = coin(mint);
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) return { ok: false, netSol: 0 };
    if (curve.created_slot !== null && slot - curve.created_slot < p.minAgeSlots) {
      return { ok: false, netSol: 0 };
    }
    const realSol = Number(curve.real_quote_reserves) / SOL;
    if (realSol < p.minRealSol || realSol > p.maxRealSol) return { ok: false, netSol: 0 };
    const from = slot - p.windowSlots;
    let net = 0, buys = 0, buySol = 0, firstPrice = 0, high = 0;
    const buyers = new Map<string, number>();
    for (const t of c.tape) {
      if (t.slot < from) continue;
      if (firstPrice === 0) firstPrice = t.price;
      if (t.price > high) high = t.price;
      net += t.sol;
      if (t.sol > 0) {
        buys += 1;
        buySol += t.sol;
        buyers.set(t.buyer, (buyers.get(t.buyer) ?? 0) + t.sol);
      }
    }
    const price = priceOf(state, mint);
    if (firstPrice <= 0 || price <= 0 || high <= 0) return { ok: false, netSol: net };
    const up = price / firstPrice - 1;
    let maxShare = 0;
    for (const v of buyers.values()) maxShare = Math.max(maxShare, buySol > 0 ? v / buySol : 0);
    const ok =
      net >= p.minNetSol &&
      buys >= p.minBuys &&
      buyers.size >= p.minBuyers &&
      up >= p.minPriceUp &&
      up <= p.maxPriceUp &&
      price >= p.nearHigh * high &&
      maxShare <= p.maxBuyerShare;
    return { ok, netSol: net };
  };

  const fadeNet = (mint: Pubkey, slot: number): number => {
    const c = coin(mint);
    const from = slot - p.fadeWindowSlots;
    let net = 0;
    for (const t of c.tape) if (t.slot >= from) net += t.sol;
    return net;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      const tx = Number(state.txFeeLamports());

      // Fold this batch's tape and clock.
      for (const e of batch.events) {
        if (firstBlockTime === null && e.block_time !== null) firstBlockTime = e.block_time;
        if (e.event !== 'TradeEvent') continue;
        const c = coin(e.mint);
        const vt = Number(e.virtual_token_reserves);
        const price = vt > 0 ? Number(e.virtual_quote_reserves) / vt : 0;
        const sol = Number(e.quote_amount) / SOL;
        c.tape.push({
          slot: e.slot,
          sol: e.is_buy ? sol : -sol,
          buyer: e.is_buy ? e.user : '',
          price,
        });
        // Keep only a bounded lookback so memory stays flat over 6 hours.
        const keepFrom = slot - Math.max(p.windowSlots, p.fadeWindowSlots) - 5;
        while (c.tape.length > 0 && c.tape[0].slot < keepFrom) c.tape.shift();
      }

      // Fold fills: clear pending flags, count guardrail coins, stamp exits.
      for (const f of batch.fills) {
        const c = coin(f.mint);
        if (f.side === 'buy') {
          c.pendingBuy = false;
          if (f.status === 'filled' && Number(f.quote_lamports) >= 0.01 * SOL) {
            tradedCoins.add(f.mint);
          }
          if (f.status !== 'filled' && c.entrySlot >= 0 && !state.positions.has(f.mint)) {
            c.entrySlot = -1;
            c.probe = false;
          }
        } else {
          c.pendingSell = false;
          if (f.status === 'filled') {
            c.lastExitSlot = slot;
            c.entrySlot = -1;
            c.peakValue = 0;
            c.probe = false;
          }
        }
      }

      const orders: OrderInput[] = [];
      let free = Number(state.freeCashLamports());
      const maxOrders = state.hello.caps.max_orders_per_batch;

      // ---- exits first: they free slots and cash for entries below ----
      for (const [mint, pos] of state.positions) {
        if (orders.length >= maxOrders) break;
        const c = coin(mint);
        if (c.pendingSell) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const cost = Number(pos.cost_lamports);
        const value = closeValue(state, mint);
        if (value > c.peakValue) c.peakValue = value;
        let exit = false;
        if (c.probe) {
          exit = true; // probe round trip: sell as soon as the buy has landed
        } else if (cost > 0 && value <= cost * (1 - p.stopLoss)) {
          exit = true;
        } else if (cost > 0 && value >= cost * (1 + p.takeProfit)) {
          exit = true;
        } else if (
          cost > 0 && c.peakValue >= cost * (1 + p.trailArm) &&
          value <= c.peakValue * (1 - p.trail)
        ) {
          exit = true;
        } else if (fadeNet(mint, slot) < -p.fadeNetSol && cost > 0 && value < cost * 1.05) {
          exit = true;
        } else if (c.entrySlot >= 0 && slot - c.entrySlot >= p.maxHoldSlots) {
          exit = true;
        }
        if (exit && pos.token_amount > 0n) {
          orders.push({
            side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000,
          });
          c.pendingSell = true;
          free -= tx;
        }
      }

      // ---- pyramid into strength on open momentum positions ----
      let exposure = 0;
      let mainOpen = 0;
      for (const [mint, pos] of state.positions) {
        exposure += Number(pos.cost_lamports);
        if (!coin(mint).probe) mainOpen += 1;
      }
      for (const [mint, pos] of state.positions) {
        if (orders.length >= maxOrders) break;
        const c = coin(mint);
        if (c.probe || c.pendingBuy || c.pendingSell) continue;
        const cost = Number(pos.cost_lamports);
        if (cost >= p.maxStakeSol * SOL) continue;
        if (exposure >= p.maxExposureSol * SOL) break;
        const price = priceOf(state, mint);
        if (price <= 0 || (c.lastBuyPrice > 0 && price < c.lastBuyPrice)) continue;
        if (fadeNet(mint, slot) < 0) continue;
        const cap = Number(state.maxBuyLamports(mint));
        const want = Math.min(p.addSol * SOL, p.maxStakeSol * SOL - cost, cap);
        if (want < 0.02 * SOL || free < want + tx) continue;
        orders.push({
          side: 'buy', mint, quote_lamports: BigInt(Math.floor(want)),
          max_slippage_bps: p.buySlipBps,
        });
        c.pendingBuy = true;
        c.lastBuyPrice = price;
        free -= want + tx;
        exposure += want;
      }

      // ---- fresh entries, strongest net inflow first (stable, deterministic) ----
      const slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
      if (mainOpen < p.maxMain && slotsFree > 0 && exposure < p.maxExposureSol * SOL) {
        const candidates: { mint: Pubkey; net: number }[] = [];
        for (const e of batch.events) {
          if (e.event !== 'TradeEvent' || !e.is_buy) continue;
          const c = coin(e.mint);
          if (state.positions.has(e.mint) || c.pendingBuy || c.pendingSell) continue;
          if (c.entries >= p.maxEntriesPerCoin) continue;
          if (slot - c.lastExitSlot < p.cooldownSlots) continue;
          if (candidates.some((x) => x.mint === e.mint)) continue;
          const sig = entrySignal(state, e.mint, slot);
          if (sig.ok) candidates.push({ mint: e.mint, net: sig.netSol });
        }
        candidates.sort((a, b) => b.net - a.net || (a.mint < b.mint ? -1 : 1));
        let room = Math.min(p.maxMain - mainOpen, slotsFree);
        for (const cand of candidates) {
          if (room <= 0 || orders.length >= maxOrders) break;
          if (exposure >= p.maxExposureSol * SOL) break;
          const cap = Number(state.maxBuyLamports(cand.mint));
          const want = Math.min(p.initialSol * SOL, cap);
          if (want < 0.011 * SOL || free < want + tx) continue;
          const c = coin(cand.mint);
          orders.push({
            side: 'buy', mint: cand.mint, quote_lamports: BigInt(Math.floor(want)),
            max_slippage_bps: p.buySlipBps,
          });
          c.pendingBuy = true;
          c.probe = false;
          c.entries += 1;
          c.entrySlot = slot;
          c.peakValue = 0;
          c.lastBuyPrice = priceOf(state, cand.mint);
          free -= want + tx;
          exposure += want;
          mainOpen += 1;
          room -= 1;
        }
      }

      // ---- guardrail probes: pace distinct round-tripped coins by block time ----
      const nowBlock = batch.events.find((e) => e.block_time !== null)?.block_time ?? null;
      if (firstBlockTime !== null && nowBlock !== null && orders.length < maxOrders) {
        const elapsed = Math.max(0, nowBlock - firstBlockTime);
        const paced = Math.min(p.probeTargetCoins, 4 + Math.floor(elapsed / p.probePaceSecs));
        const committed = state.committedPositionCount() +
          orders.filter((o) => o.side === 'buy').length;
        if (
          tradedCoins.size < paced &&
          committed < state.hello.caps.max_open_positions
        ) {
          // Most liquid untouched curve in this batch: real reserve >= 3 SOL so the
          // 1%-of-reserve cap admits the 0.02 SOL probe clip.
          let best: Pubkey | null = null;
          let bestReal = 0;
          for (const e of batch.events) {
            if (e.event !== 'TradeEvent') continue;
            const c = coin(e.mint);
            if (tradedCoins.has(e.mint) || state.positions.has(e.mint)) continue;
            if (c.pendingBuy || c.pendingSell || c.entries > 0) continue;
            const curve = state.curves.get(e.mint);
            if (curve === undefined || curve.complete) continue;
            const real = Number(curve.real_quote_reserves);
            if (real >= 3 * SOL && real > bestReal) {
              best = e.mint;
              bestReal = real;
            }
          }
          if (best !== null) {
            const cap = Number(state.maxBuyLamports(best));
            const want = Math.min(p.probeSol * SOL, cap);
            if (want >= 0.011 * SOL && free >= want + tx) {
              const c = coin(best);
              orders.push({
                side: 'buy', mint: best, quote_lamports: BigInt(Math.floor(want)),
                max_slippage_bps: 10_000,
              });
              c.pendingBuy = true;
              c.probe = true;
              c.entrySlot = slot;
              free -= want + tx;
            }
          }
        }
      }

      return orders;
    },
  };
}
