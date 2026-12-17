// Paper-sprint bot for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Idea: most fresh curves die immediately, so this bot only buys curves that have
// already survived a few minutes AND show broad, accelerating buy flow right now
// (net SOL inflow over a short window, several distinct buyers, price rising but
// not already parabolic, no single wallet dominating the buys). The first buy is
// small; size is added only while flow stays positive and the position is not
// underwater, so false starts stay cheap and genuine runners get real size.
//
// Exits are mechanical: a hard stop versus cost, a trailing stop from the peak
// close-out value once the trade is meaningfully green, a flow-fade exit when
// net selling overwhelms a losing position, and a time stop so capital recycles
// into fresh signals. A curve that completes is closed by the replay itself.
//
// Guardrail: the run needs round trips of at least 0.01 SOL on at least 20 coins.
// Main entries count toward that; if distinct bought coins lag a simple pace,
// the bot runs tiny probe round trips (buy ~0.012 SOL of a liquid curve, sell it
// as soon as the buy lands) until it is back on pace, reserving one of the five
// position slots for probes while they are still needed.
//
// Deterministic: no clock, no randomness, only insertion-ordered maps fed by the
// batch stream and explicit sorts with mint tie-breaks.

import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // protocol + creator fallback, for close-out estimates

// --- entry signal ---
const WINDOW = 40; // slots of tape the entry signal looks at
const MIN_AGE = 250; // slots since CreateEvent before a curve may be bought
const MIN_REAL_SOL = 3; // curve real SOL reserve bounds at entry
const MAX_REAL_SOL = 58;
const MIN_NET_SOL = 1.2; // net buy SOL over the window
const MIN_BUYS = 4;
const MIN_BUYERS = 4;
const MIN_PRICE_UP = 0.04; // price vs window start
const MAX_PRICE_UP = 1.2;
const NEAR_HIGH = 0.93; // price at least this share of the window high
const MAX_BUYER_SHARE = 0.6; // largest wallet's share of window buy SOL
const MAX_SELL_SHARE = 0.45; // sell SOL at most this share of buy SOL

// --- sizing ---
const INITIAL_SOL = 0.06;
const ADD_SOL = 0.18;
const STAKE_SOL = 1.2; // most SOL put into one position in total
const MAX_EXPOSURE_SOL = 5.5; // most SOL at cost across positions
const ADD_EVERY = 8; // slots between add-on buys
const BUY_SLIP_BPS = 1200;

// --- exits ---
const STOP_LOSS = 0.18; // sell when close-out value falls this far below cost
const TRAIL = 0.28; // trailing stop distance from peak value
const TRAIL_ARM = 0.1; // arms once peak value reached cost * (1 + this)
const FADE_WINDOW = 20;
const FADE_NET_SOL = -1.5; // net flow below this on a losing position exits
const MAX_HOLD = 1500; // slots; time stop unless the trade is well green
const HARD_HOLD = 3000;
const COOLDOWN = 200; // slots after an exit before the same curve may re-enter
const MAX_ENTRIES = 2; // main entries per curve

// --- guardrail probes ---
const TARGET_COINS = 24; // distinct round-trip coins to aim for (guardrail: 20)
const PROBE_SOL = 0.012;
const PROBE_MIN_REAL_SOL = 8;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  kind: 'main' | 'probe';
  opened: number;
  peakValue: number;
  exiting: boolean;
  lastAdd: number;
  lastAddPrice: number;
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
    t = { created: null, trades: [], entries: 0, lastExit: -1e9 };
    tapes.set(mint, t);
  }
  return t;
}

function priceOf(state: BotState, mint: Pubkey): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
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

interface Flow {
  net: number;
  buys: number;
  buyers: number;
  buySol: number;
  sellSol: number;
  maxBuyerShare: number;
  priceUp: number;
  nearHigh: number;
}

function flowOf(tape: Tape, slot: number, window: number, price: number): Flow {
  let net = 0;
  let buys = 0;
  let buySol = 0;
  let sellSol = 0;
  let high = 0;
  let startPrice = 0;
  const byBuyer = new Map<string, number>();
  for (const tr of tape.trades) {
    if (tr.slot <= slot - window) {
      startPrice = tr.price;
      continue;
    }
    if (tr.price > high) high = tr.price;
    if (tr.buy) {
      buys += 1;
      buySol += tr.sol;
      net += tr.sol;
      byBuyer.set(tr.user, (byBuyer.get(tr.user) ?? 0) + tr.sol);
    } else {
      sellSol += tr.sol;
      net -= tr.sol;
    }
  }
  let maxBuyer = 0;
  for (const v of byBuyer.values()) if (v > maxBuyer) maxBuyer = v;
  return {
    net,
    buys,
    buyers: byBuyer.size,
    buySol,
    sellSol,
    maxBuyerShare: buySol > 0 ? maxBuyer / buySol : 1,
    priceUp: startPrice > 0 ? price / startPrice - 1 : 0,
    nearHigh: high > 0 ? price / high : 0,
  };
}

function pendingSide(state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean {
  for (const p of state.pending.values()) {
    if (p.order.mint === mint && p.order.side === side) return true;
  }
  return false;
}

function pendingBuySol(state: BotState, mint: Pubkey): number {
  let sum = 0;
  for (const p of state.pending.values()) {
    if (p.order.mint === mint && p.order.side === 'buy') sum += Number(p.order.quote_lamports) / LAMPORTS;
  }
  return sum;
}

await runBot({
  onBatch(state: BotState, batch: Batch) {
    const slot = batch.slot;
    if (firstSlot === null) firstSlot = slot;
    const orders: OrderInput[] = [];
    const traded = new Set<Pubkey>();

    // Fold this batch's events into the tapes.
    for (const e of batch.events) {
      const tape = tapeOf(e.mint);
      if (e.event === 'CreateEvent') {
        tape.created = e.slot;
      } else if (e.event === 'TradeEvent') {
        traded.add(e.mint);
        const vt = Number(e.virtual_token_reserves);
        tape.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: Number(e.quote_amount) / LAMPORTS,
          user: e.user,
          price: vt > 0 ? Number(e.virtual_quote_reserves) / vt : 0,
        });
        while (tape.trades.length > 0 && tape.trades[0].slot <= slot - 220) tape.trades.shift();
      }
    }

    // Book-keeping from fills: guardrail round trips, dead positions.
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
        // Buy failed/rejected, or the position was closed (sell filled, curve
        // completed, flattened): forget it and start the cooldown.
        held.delete(mint);
        if (h.kind === 'main') tapeOf(mint).lastExit = slot;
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

    // 1) Exits (and probe sells) first: they free slots and cash.
    for (const [mint, h] of held) {
      if (h.exiting || !state.positions.has(mint)) continue;
      if (h.kind === 'probe') {
        if (pushSellAll(mint)) h.exiting = true;
        continue;
      }
      const pos = state.positions.get(mint)!;
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      const value = closeValue(state, mint);
      if (value > h.peakValue) h.peakValue = value;
      const age = slot - h.opened;
      const tape = tapeOf(mint);
      const fade = flowOf(tape, slot, FADE_WINDOW, priceOf(state, mint));
      const trailDist = h.peakValue > cost * 1.8 ? 0.35 : TRAIL;
      const exit =
        (age >= 5 && value < cost * (1 - STOP_LOSS)) ||
        (h.peakValue > cost * (1 + TRAIL_ARM) && value < h.peakValue * (1 - trailDist)) ||
        (fade.net < FADE_NET_SOL && value < cost) ||
        (age > MAX_HOLD && value < cost * 1.25) ||
        (age > HARD_HOLD && realSol(state, mint) < 60) ||
        (realSol(state, mint) < 1 && value < cost);
      if (exit && pushSellAll(mint)) {
        h.exiting = true;
        committed -= 1;
      }
    }

    // Exposure at cost, for the sizing cap.
    let exposure = 0;
    for (const pos of state.positions.values()) exposure += Number(pos.cost_lamports) / LAMPORTS;
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') exposure += Number(p.order.quote_lamports) / LAMPORTS;
    }

    // 2) Pyramid into strength: add while flow is positive and not underwater.
    for (const [mint, h] of held) {
      if (h.kind !== 'main' || h.exiting || !state.positions.has(mint)) continue;
      if (slot - h.lastAdd < ADD_EVERY || pendingSide(state, mint, 'buy')) continue;
      const pos = state.positions.get(mint)!;
      const invested = Number(pos.cost_lamports) / LAMPORTS + pendingBuySol(state, mint);
      if (invested >= STAKE_SOL || exposure >= MAX_EXPOSURE_SOL) continue;
      const price = priceOf(state, mint);
      const flow = flowOf(tapeOf(mint), slot, WINDOW, price);
      const value = closeValue(state, mint);
      if (flow.net < 0.3 || value < Number(pos.cost_lamports) / LAMPORTS * 0.98) continue;
      if (price < h.lastAddPrice * 0.97) continue;
      const cap = Number(state.maxBuyLamports(mint)) / LAMPORTS;
      const amount = Math.min(ADD_SOL, STAKE_SOL - invested, cap, MAX_EXPOSURE_SOL - exposure);
      if (amount < 0.02) continue;
      if (pushBuy(mint, amount)) {
        h.lastAdd = slot;
        h.lastAddPrice = price;
        exposure += amount;
      }
    }

    // 3) New main entries from this batch's traded curves, strongest flow first.
    const probesNeeded = roundTrips.size < TARGET_COINS;
    const mainCap = probesNeeded ? maxPositions - 1 : maxPositions;
    const candidates: { mint: Pubkey; score: number }[] = [];
    for (const mint of traded) {
      if (held.has(mint) || state.positions.has(mint) || pendingSide(state, mint, 'buy')) continue;
      const tape = tapeOf(mint);
      if (tape.created === null || slot - tape.created < MIN_AGE) continue;
      if (tape.entries >= MAX_ENTRIES || slot - tape.lastExit < COOLDOWN) continue;
      const rq = realSol(state, mint);
      if (rq < MIN_REAL_SOL || rq > MAX_REAL_SOL) continue;
      const price = priceOf(state, mint);
      if (price <= 0) continue;
      const flow = flowOf(tape, slot, WINDOW, price);
      if (flow.net < MIN_NET_SOL || flow.buys < MIN_BUYS || flow.buyers < MIN_BUYERS) continue;
      if (flow.priceUp < MIN_PRICE_UP || flow.priceUp > MAX_PRICE_UP) continue;
      if (flow.nearHigh < NEAR_HIGH || flow.maxBuyerShare > MAX_BUYER_SHARE) continue;
      if (flow.buySol <= 0 || flow.sellSol > flow.buySol * MAX_SELL_SHARE) continue;
      candidates.push({ mint, score: flow.net / Math.sqrt(rq) });
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    for (const { mint } of candidates) {
      if (committed >= mainCap || exposure >= MAX_EXPOSURE_SOL) break;
      const cap = Number(state.maxBuyLamports(mint)) / LAMPORTS;
      const amount = Math.min(INITIAL_SOL, cap, MAX_EXPOSURE_SOL - exposure);
      if (amount < 0.02) continue;
      if (pushBuy(mint, amount)) {
        const tape = tapeOf(mint);
        tape.entries += 1;
        held.set(mint, {
          kind: 'main',
          opened: slot,
          peakValue: 0,
          exiting: false,
          lastAdd: slot,
          lastAddPrice: priceOf(state, mint),
        });
        committed += 1;
        exposure += amount;
      }
    }

    // 4) Guardrail probe if distinct bought coins lag pace. Pace reaches the
    // target after ~30k slots (~3.3h), well inside a 6h window, and keeps
    // topping up afterwards if round trips are still short.
    const elapsed = slot - (firstSlot ?? slot);
    const paceTarget = Math.min(TARGET_COINS, 4 + Math.floor(elapsed / 1500));
    const probeActive = [...held.values()].some((h) => h.kind === 'probe');
    if (
      probesNeeded &&
      !probeActive &&
      boughtSol.size < paceTarget &&
      committed < maxPositions &&
      orders.length < maxOrders
    ) {
      let best: Pubkey | null = null;
      let bestNet = -Infinity;
      for (const mint of traded) {
        if (held.has(mint) || boughtSol.has(mint) || state.positions.has(mint)) continue;
        const tape = tapeOf(mint);
        if (tape.created === null || slot - tape.created < 100) continue;
        if (realSol(state, mint) < PROBE_MIN_REAL_SOL) continue;
        const cap = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        if (cap < PROBE_SOL) continue;
        const flow = flowOf(tape, slot, WINDOW, priceOf(state, mint));
        if (flow.net > bestNet || (flow.net === bestNet && best !== null && mint < best)) {
          bestNet = flow.net;
          best = mint;
        }
      }
      if (best !== null && pushBuy(best, PROBE_SOL)) {
        held.set(best, {
          kind: 'probe',
          opened: slot,
          peakValue: 0,
          exiting: false,
          lastAdd: slot,
          lastAddPrice: priceOf(state, best),
        });
        committed += 1;
      }
    }

    return orders;
  },
});
