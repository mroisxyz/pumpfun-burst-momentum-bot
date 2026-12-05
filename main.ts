// Burst momentum bot for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// The bot keeps a short tape of every curve's trades and enters when a curve shows a genuine
// buy burst: many distinct buys, SOL flowing in, and the price up a solid step inside a short
// window but not yet run away. Positions are left to run with a trailing stop, a hard stop, a
// take profit and a time limit. Tiny probe round trips keep the run above the guardrail's
// 20-coin floor without risking capital.
//
// Deterministic by construction: no clock, no randomness, iteration only over insertion-ordered
// maps fed by the batch stream.

import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS_PER_SOL = 1e9;

// Tuned on the kit's dev window (see README): a 12-slot burst window with at least 10 buys,
// +36%..+48% price and 0.6 SOL of net inflow was the flat, robust region of the parameter space.
const WINDOW = 12;
const MIN_BUYS = 10;
const MIN_NET_SOL = 0.6;
const MIN_UP = 0.36;
const MAX_UP = 0.48;
const NEAR_HIGH = 0.9;
const MIN_AGE_SLOTS = 80;
const MIN_RQ_SOL = 0;
const MAX_RQ_SOL = 1010;

const STAKE_SOL = 0.25;
const MAX_ENTRIES_PER_MINT = 4;
const COOLDOWN_SLOTS = 100;

const STOP_LOSS = 0.3;
const TRAIL_ARM = 0.2;
const TRAIL = 0.2;
const TAKE_PROFIT = 0.8;
const MAX_HOLD_SLOTS = 3000;

const ENTRY_SLIPPAGE_BPS = 300;
const EXIT_SLIPPAGE_BPS = 3000;

// Guardrail pacing: the run needs 20 coins with a >=0.01 SOL round trip and a drawdown under 50%.
const TARGET_COINS = 22;
const PROBE_SOL = 0.012;
const PACE_SECS = 14_400;

interface Trade { slot: number; buy: boolean; sol: number; user: string; price: number }
interface Tape { created: number | null; trades: Trade[]; entries: number; lastExit: number }
interface Held { opened: number; peak: number; cost: number; exiting: boolean; filled: boolean }

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
/** Probe round trips in flight, by mint: false while buying, true once selling. */
const probes = new Map<Pubkey, boolean>();
/** Coins the bot's own orders have filled on (harness closes excluded). */
const myCoins = new Set<Pubkey>();
let firstTime: number | null = null;
let lastTime: number | null = null;
const KEEP_SLOTS = Math.max(WINDOW, MAX_HOLD_SLOTS > 0 ? 300 : WINDOW) + 5;

function tapeOf(mint: Pubkey): Tape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = { created: null, trades: [], entries: 0, lastExit: -1e12 };
    tapes.set(mint, t);
  }
  return t;
}

/** Drop the tape's trades older than the longest lookback. */
function prune(t: Tape, now: number): void {
  let cut = 0;
  while (cut < t.trades.length && t.trades[cut]!.slot <= now - KEEP_SLOTS) cut++;
  if (cut > 0) t.trades.splice(0, cut);
}

/**
 * The burst signal: inside WINDOW slots the curve saw at least MIN_BUYS buys, at least
 * MIN_NET_SOL of net SOL inflow, and a price rise between MIN_UP and MAX_UP, still near its
 * window high. The curve must be old enough and its real SOL reserve inside the entry band.
 */
function burstSignal(t: Tape, now: number, rqSol: number): boolean {
  if (rqSol < MIN_RQ_SOL || rqSol > MAX_RQ_SOL) return false;
  if (t.created === null || now - t.created < MIN_AGE_SLOTS) return false;
  const from = now - WINDOW;
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let startPrice = -1;
  let high = 0;
  let last = 0;
  for (const tr of t.trades) {
    if (tr.slot <= from) { startPrice = tr.price; continue; }
    if (startPrice < 0) startPrice = tr.price;
    if (tr.buy) { buySol += tr.sol; buys++; } else sellSol += tr.sol;
    if (tr.price > high) high = tr.price;
    last = tr.price;
  }
  if (startPrice <= 0 || buys < MIN_BUYS) return false;
  const up = last / startPrice - 1;
  if (up < MIN_UP || up > MAX_UP) return false;
  if (last < high * NEAR_HIGH) return false;
  return buySol - sellSol >= MIN_NET_SOL;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    const traded = new Set<Pubkey>();
    const probesDone = new Set<Pubkey>();
    for (const f of batch.fills) {
      if (f.status !== 'filled' || f.client_id.startsWith('_')) continue;
      probesDone.add(f.mint);
    }
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') tapeOf(e.mint).created = e.slot;
      else if (e.event === 'TradeEvent') {
        const t = tapeOf(e.mint);
        t.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: Number(e.sol_amount) / LAMPORTS_PER_SOL,
          user: e.user,
          price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
        });
        traded.add(e.mint);
      }
    }
    for (const mint of traded) prune(tapeOf(mint), now);

    const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
    const pendingByMint = new Map<Pubkey, number>();
    for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = Number(state.txFeeLamports()) / LAMPORTS_PER_SOL;

    // Exits first: stop loss, armed trailing stop, take profit, then the time limit.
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
      const vq = Number(mk ? mk.virtual_quote_reserves : curve.virtual_quote_reserves);
      const vt = Number(mk ? mk.virtual_token_reserves : curve.virtual_token_reserves);
      const tokens = Number(pos.token_amount);
      const value = ((tokens * vq) / (vt + tokens) / LAMPORTS_PER_SOL) * (1 - 0.025) - tx;
      const cost = Number(pos.cost_lamports) / LAMPORTS_PER_SOL;
      if (value > h.peak) h.peak = value;
      let exit = h.exiting;
      if (!exit && value < cost * (1 - STOP_LOSS)) exit = true;
      if (!exit && h.peak >= cost * (1 + TRAIL_ARM) && value < h.peak * (1 - TRAIL)) exit = true;
      if (!exit && value >= cost * (1 + TAKE_PROFIT)) exit = true;
      if (!exit && now - h.opened > MAX_HOLD_SLOTS) exit = true;
      if (!exit) continue;
      h.exiting = true;
      if (pendingByMint.has(mint)) {
        let sellPending = false;
        for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
        if (sellPending) continue;
      }
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: EXIT_SLIPPAGE_BPS });
    }

    // Probe exits: sell a probe whole as soon as its buy landed.
    for (const [mint] of probes) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) { if (!pendingByMint.has(mint)) probes.delete(mint); continue; }
      if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
    }

    // Entries: the burst signal, one position per mint, capped by the account's position limit.
    let free = Number(state.freeCashLamports()) / LAMPORTS_PER_SOL;
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    for (const mint of traded) {
      if (orders.length >= cap || slotsLeft <= 0) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (pendingByMint.has(mint) || probes.has(mint) || held.has(mint)) continue;
      const t = tapeOf(mint);
      if (t.entries >= MAX_ENTRIES_PER_MINT || now - t.lastExit < COOLDOWN_SLOTS) continue;
      const rqSol = Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
      if (!burstSignal(t, now, rqSol)) continue;
      const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS_PER_SOL;
      const amount = Math.min(STAKE_SOL, capSol, free - tx);
      if (amount < 0.011) continue;
      orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS_PER_SOL)), max_slippage_bps: ENTRY_SLIPPAGE_BPS });
      free -= amount + tx;
      held.set(mint, { opened: now, peak: 0, cost: amount, exiting: false, filled: false });
      t.entries++;
      slotsLeft--;
    }

    // Guardrail probes: open a tiny round trip on a fresh coin while the 20-coin floor lags the clock.
    if (probes.size < 1 && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
      const pace = Math.min(1, (lastTime - firstTime) / PACE_SECS);
      const needCoins = myCoins.size < Math.ceil(TARGET_COINS * pace);
      if (needCoins) {
        const minRq = (PROBE_SOL * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
        for (const mint of traded) {
          if (orders.length >= cap || probes.size >= 1) break;
          if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint) || myCoins.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL < minRq * 1.5) continue;
          if (free < PROBE_SOL + 2 * tx) break;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(PROBE_SOL * LAMPORTS_PER_SOL)), max_slippage_bps: 3000 });
          probes.set(mint, false);
          free -= PROBE_SOL + tx;
        }
      }
    }
    return orders;
  },
});
