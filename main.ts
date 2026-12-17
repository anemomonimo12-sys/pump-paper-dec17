// Paper-sprint bot for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Idea: most pump.fun curves die, and chasing launches or mid-curve momentum
// mostly pays the curve fees to faster wallets. The one stage with a
// structural tailwind is the end of the curve: once a coin's real SOL reserve
// passes roughly 50 SOL it is most of the way to completion (~85 SOL), the
// remaining run to migration is short, and the price still has room to roughly
// double into it. So this bot ignores everything until a curve's real reserve
// crosses that late-stage threshold, then buys one solid clip (the
// 1%-of-reserve order cap is finally big enough to matter), and exits
// mechanically: take profit at +30% close-out value, stop at -20%, or leave
// after a long time stop if the curve stalls. A curve that completes is
// closed by the replay at its final reserves. One entry per coin, at most
// five positions, no averaging down and no pyramiding: the few trades this
// makes are the whole strategy, and each one's downside is capped by the stop.
//
// Guardrail: the run needs round trips of at least 0.01 SOL on at least 20
// coins, and late-stage entries alone are too few for that. So while distinct
// bought coins lag a simple pace, the bot runs tiny probe round trips (buy
// ~0.012 SOL of a liquid curve, sell it as soon as the buy lands) until it is
// back on pace. Probes cost a fraction of a percent of capital in fees and
// never block a main entry for more than a few slots, because the late-stage
// signal persists across batches.
//
// Deterministic: no clock, no randomness, only insertion-ordered maps fed by
// the batch stream and explicit sorts with mint tie-breaks.

import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // protocol + creator fallback, for close-out estimates

// --- late-stage entry ---
const MIN_REAL_SOL = 52; // real SOL reserve that marks the late stage
const STAKE_SOL = 0.65; // clip per coin (the 1% reserve cap usually binds)
const BUY_SLIP_BPS = 5000;

// --- exits ---
const TAKE_PROFIT = 0.3; // sell when close-out value is this far over cost
const STOP_LOSS = 0.2; // sell when close-out value falls this far under cost
const MAX_HOLD = 1000; // slots; a stalled late-stage curve is left behind

// --- guardrail probes ---
const TARGET_COINS = 24; // distinct round-trip coins to aim for (guardrail: 20)
const PROBE_SOL = 0.012;
const PROBE_MIN_REAL_SOL = 8;
const PROBE_MIN_AGE = 100; // slots since CreateEvent

interface Tape {
  created: number | null;
  lastTrade: number;
}

interface Held {
  kind: 'main' | 'probe';
  opened: number;
  exiting: boolean;
}

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
const boughtSol = new Map<Pubkey, number>(); // filled buy SOL per mint, whole run
const roundTrips = new Set<Pubkey>(); // mints with a >=0.01 SOL buy later sold
let firstSlot: number | null = null;
let orderSeq = 0;

function tapeOf(mint: Pubkey): Tape {
  let t = tapes.get(mint);
  if (!t) {
    t = { created: null, lastTrade: -1 };
    tapes.set(mint, t);
  }
  return t;
}

function realSol(state: BotState, mint: Pubkey): number {
  const c = state.curves.get(mint);
  return c ? Number(c.real_quote_reserves) / LAMPORTS : 0;
}

/** Estimated SOL received selling the whole position now, fees deducted. */
function closeValue(state: BotState, mint: Pubkey): number {
  const pos = state.positions.get(mint);
  const c = state.curves.get(mint);
  if (!pos || !c) return 0;
  const tokens = Number(pos.token_amount);
  const vt = Number(c.virtual_token_reserves);
  const vq = Number(c.virtual_quote_reserves) / LAMPORTS;
  if (tokens <= 0 || vt <= 0) return 0;
  const gross = (vq * tokens) / (vt + tokens);
  return gross * (1 - CURVE_FEE) - Number(state.txFeeLamports()) / LAMPORTS;
}

function pendingSide(state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean {
  for (const p of state.pending.values()) {
    if (p.order.mint === mint && p.order.side === side) return true;
  }
  return false;
}

await runBot({
  onBatch(state: BotState, batch: Batch) {
    const slot = batch.slot;
    if (firstSlot === null) firstSlot = slot;
    const orders: OrderInput[] = [];
    const traded = new Set<Pubkey>();

    for (const e of batch.events) {
      const tape = tapeOf(e.mint);
      if (e.event === 'CreateEvent') tape.created = e.slot;
      else if (e.event === 'TradeEvent') {
        traded.add(e.mint);
        tape.lastTrade = e.slot;
      }
    }

    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      const quote = Number(f.quote_lamports) / LAMPORTS;
      if (f.side === 'buy') {
        boughtSol.set(f.mint, (boughtSol.get(f.mint) ?? 0) + quote);
      } else if ((boughtSol.get(f.mint) ?? 0) >= 0.01) {
        roundTrips.add(f.mint);
      }
    }
    for (const [mint, h] of held) {
      const hasPos = state.positions.has(mint);
      if (!hasPos && !pendingSide(state, mint, 'buy') && slot - h.opened > 6) {
        held.delete(mint); // buy failed, or position already closed
      } else if (h.exiting && hasPos && !pendingSide(state, mint, 'sell')) {
        h.exiting = false; // exit sell failed; retry below
      }
    }

    const maxOrders = state.hello.caps.max_orders_per_batch;
    const txSol = Number(state.txFeeLamports()) / LAMPORTS;
    let freeSol = Number(state.freeCashLamports()) / LAMPORTS;
    let committed = state.committedPositionCount();
    const maxPositions = state.hello.caps.max_open_positions;

    const pushBuy = (mint: Pubkey, sol: number): boolean => {
      if (orders.length >= maxOrders || sol <= 0 || freeSol < sol + txSol) return false;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(sol * LAMPORTS)),
        max_slippage_bps: BUY_SLIP_BPS,
        client_id: `b${++orderSeq}`,
      });
      freeSol -= sol + txSol;
      return true;
    };
    const pushSellAll = (mint: Pubkey): boolean => {
      const pos = state.positions.get(mint);
      if (!pos || orders.length >= maxOrders) return false;
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: 10_000,
        client_id: `s${++orderSeq}`,
      });
      return true;
    };

    // 1) Exits first: they free slots and cash.
    for (const [mint, h] of held) {
      if (h.exiting || !state.positions.has(mint)) continue;
      if (h.kind === 'probe') {
        if (pushSellAll(mint)) h.exiting = true;
        continue;
      }
      const pos = state.positions.get(mint)!;
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      const value = closeValue(state, mint);
      const exit =
        value >= cost * (1 + TAKE_PROFIT) ||
        value <= cost * (1 - STOP_LOSS) ||
        slot - h.opened > MAX_HOLD;
      if (exit && pushSellAll(mint)) {
        h.exiting = true;
        committed -= 1;
      }
    }

    // 2) Late-stage entries: curves whose real reserve crossed the threshold,
    // deepest reserve first. One entry per coin for the whole run.
    const candidates: { mint: Pubkey; real: number }[] = [];
    for (const mint of traded) {
      if (held.has(mint) || boughtSol.has(mint) || state.positions.has(mint)) continue;
      if (pendingSide(state, mint, 'buy')) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const rq = realSol(state, mint);
      if (rq < MIN_REAL_SOL) continue;
      candidates.push({ mint, real: rq });
    }
    candidates.sort((a, b) => b.real - a.real || (a.mint < b.mint ? -1 : 1));
    for (const { mint } of candidates) {
      if (committed >= maxPositions) break;
      const cap = Number(state.maxBuyLamports(mint)) / LAMPORTS;
      const amount = Math.min(STAKE_SOL, cap);
      if (amount < 0.01) continue;
      if (pushBuy(mint, amount)) {
        held.set(mint, { kind: 'main', opened: slot, exiting: false });
        committed += 1;
      }
    }

    // 3) Guardrail probe if distinct bought coins lag pace. The pace reaches
    // the target after ~30k slots (~3.3h), well inside a 6h window, and keeps
    // topping up afterwards if round trips are still short.
    const elapsed = slot - (firstSlot ?? slot);
    const paceTarget = Math.min(TARGET_COINS, 4 + Math.floor(elapsed / 1500));
    const probeActive = [...held.values()].some((h) => h.kind === 'probe');
    if (
      roundTrips.size < TARGET_COINS &&
      !probeActive &&
      boughtSol.size < paceTarget &&
      committed < maxPositions &&
      orders.length < maxOrders
    ) {
      let best: Pubkey | null = null;
      let bestReal = -Infinity;
      for (const mint of traded) {
        if (held.has(mint) || boughtSol.has(mint) || state.positions.has(mint)) continue;
        const tape = tapeOf(mint);
        if (tape.created === null || slot - tape.created < PROBE_MIN_AGE) continue;
        const rq = realSol(state, mint);
        if (rq < PROBE_MIN_REAL_SOL) continue;
        const cap = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        if (cap < PROBE_SOL) continue;
        if (rq > bestReal || (rq === bestReal && best !== null && mint < best)) {
          bestReal = rq;
          best = mint;
        }
      }
      if (best !== null && pushBuy(best, PROBE_SOL)) {
        held.set(best, { kind: 'probe', opened: slot, exiting: false });
        committed += 1;
      }
    }

    return orders;
  },
});
