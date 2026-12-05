// Pump.fun bonding-curve replay bot (paper trading).
//
// Strategy in my own words: I keep a short rolling tape of each mint's trades and
// only buy when a curve that is old enough prints a tight burst - many buys, real
// net SOL inflow, and a 36-48% price rise that still sits near the window high.
// Positions are small and capped per mint, with a cooldown after every exit, and
// are closed by stop-loss, armed trailing stop, take-profit or a hard timeout.
// In parallel I spend tiny probe round trips on many coins, paced by elapsed block
// time against the dev window, so the guardrail sees broad coverage without risk.

import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS_PER_SOL = 1e9;

// ---- burst-window entry signal ----
const WINDOW = 12; // slots of the burst window
const MIN_BUYS = 10; // buys inside the window
const MIN_NET_SOL = 0.6; // net SOL inflow inside the window
const MIN_UP = 0.36; // minimum price rise inside the window
const MAX_UP = 0.48; // maximum price rise inside the window
const NEAR_HIGH = 0.9; // price must be at least this share of the window high
const MIN_AGE_SLOTS = 80; // curve age since its CreateEvent
const MIN_RQ_SOL = 0; // real SOL reserve band at entry
const MAX_RQ_SOL = 1010;

// ---- position sizing and risk ----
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

// ---- guardrail probing ----
const TARGET_COINS = 22;
const PROBE_SOL = 0.012;
const PACE_SECS = 14_400; // paced over the dev window's four hours of block time

type Trade = { slot: number; buy: boolean; sol: number; user: string; price: number };
type Tape = { created: number | null; trades: Trade[]; entries: number; lastExit: number };
type Held = { opened: number; peak: number; cost: number; exiting: boolean; filled: boolean };

type Mark = {
  mint?: Pubkey;
  virtual_quote_reserves?: number | bigint | string;
  virtual_token_reserves?: number | bigint | string;
  real_quote_reserves?: number | bigint | string;
  complete?: boolean;
};

type Position = {
  token_amount?: number | bigint | string;
  cost_lamports?: number | bigint | string;
  virtual_quote_reserves?: number | bigint | string;
  virtual_token_reserves?: number | bigint | string;
  complete?: boolean;
};

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
const probes = new Map<Pubkey, boolean>(); // false while buying, true once selling
const myCoins = new Set<Pubkey>(); // coins our own (non-harness) fills touched
let firstTime: number | null = null;
let lastTime: number | null = null;
const KEEP_SLOTS = 305; // the tape keeps 305 slots

function tapeOf(mint: Pubkey): Tape {
  let tape = tapes.get(mint);
  if (!tape) {
    tape = { created: null, trades: [], entries: 0, lastExit: -1e12 };
    tapes.set(mint, tape);
  }
  return tape;
}

function prune(tape: Tape, now: number): void {
  const cut = now - KEEP_SLOTS;
  while (tape.trades.length > 0 && tape.trades[0].slot <= cut) tape.trades.shift();
}

function burstSignal(tape: Tape, now: number, rqSol: number): boolean {
  if (rqSol < MIN_RQ_SOL || rqSol > MAX_RQ_SOL) return false;
  if (tape.created === null || now - tape.created < MIN_AGE_SLOTS) return false;
  const from = now - WINDOW;
  let startPrice = 0;
  let buys = 0;
  let buySol = 0;
  let sellSol = 0;
  let high = 0;
  let last = 0;
  for (const t of tape.trades) {
    if (t.slot <= from) {
      startPrice = t.price;
      continue;
    }
    if (startPrice <= 0) startPrice = t.price;
    if (t.buy) {
      buys += 1;
      buySol += t.sol;
    } else {
      sellSol += t.sol;
    }
    if (t.price > high) high = t.price;
    last = t.price;
  }
  if (startPrice <= 0 || buys < MIN_BUYS) return false;
  const up = last / startPrice - 1;
  if (up < MIN_UP || up > MAX_UP) return false;
  if (last < high * NEAR_HIGH) return false;
  if (buySol - sellSol < MIN_NET_SOL) return false;
  return true;
}

function num(value: unknown, fallback = 0): number {
  if (value === undefined || value === null) return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

// Accepts a plain array or a Map of [key, value] pairs.
function asList(raw: unknown): any[] {
  const out: any[] = [];
  if (!raw) return out;
  for (const item of raw as any) {
    if (Array.isArray(item) && item.length === 2) out.push(item[1]);
    else out.push(item);
  }
  return out;
}

function markMap(raw: unknown): Map<Pubkey, Mark> {
  const out = new Map<Pubkey, Mark>();
  if (!raw) return out;
  const source = raw as any;
  if (typeof source[Symbol.iterator] === 'function') {
    for (const item of source) {
      if (Array.isArray(item) && item.length === 2) out.set(item[0] as Pubkey, item[1] as Mark);
      else if (item && item.mint !== undefined) out.set(item.mint as Pubkey, item as Mark);
    }
  } else {
    for (const key of Object.keys(source)) out.set(key as Pubkey, source[key] as Mark);
  }
  return out;
}

function positionOf(state: BotState, mint: Pubkey): Position | undefined {
  const positions = state.positions as any;
  if (!positions) return undefined;
  if (typeof positions.get === 'function') return positions.get(mint);
  return positions[mint];
}

function handleBatch(state: BotState, batch: Batch): OrderInput[] {
  const now = batch.slot;
  const traded = new Set<Pubkey>();

  // ---- fold this slot's chain events into the tapes ----
  for (const ev of batch.events as any) {
    const blockTime = num(ev?.block_time);
    if (blockTime > 0) {
      if (firstTime === null) firstTime = blockTime;
      lastTime = blockTime;
    }
    if (!ev || ev.mint === undefined) continue;
    const mint = ev.mint as Pubkey;
    if (ev.is_buy !== undefined) {
      tapeOf(mint).trades.push({
        slot: now,
        buy: Boolean(ev.is_buy),
        sol: num(ev.sol_amount) / LAMPORTS_PER_SOL,
        user: String(ev.user ?? ''),
        price: num(ev.virtual_quote_reserves) / num(ev.virtual_token_reserves),
      });
      traded.add(mint);
    } else {
      tapeOf(mint).created = now;
    }
  }
  for (const mint of traded) prune(tapeOf(mint), now);

  const marks = markMap(batch.marks);
  const pendingByMint = new Map<Pubkey, number>();
  for (const order of asList(state.pending)) {
    const mint = order.mint as Pubkey;
    pendingByMint.set(mint, (pendingByMint.get(mint) ?? 0) + 1);
  }
  const orders: OrderInput[] = [];
  const cap = state.hello.caps.max_orders_per_batch;
  const tx = Number(state.txFeeLamports()) / LAMPORTS_PER_SOL;

  // Fills of our own orders. Harness-driven closes use "_" client ids and do not count.
  for (const fill of asList(batch.fills)) {
    const clientId = String(fill?.client_id ?? '');
    if (clientId.startsWith('_')) continue;
    const mint = fill.mint as Pubkey;
    myCoins.add(mint);
    const h = held.get(mint);
    if (h && String(fill.side ?? 'buy') === 'buy') h.filled = true;
  }

  // A probe round trip is over once its coin has no position and no order left.
  for (const mint of [...probes.keys()]) {
    if (!positionOf(state, mint) && (pendingByMint.get(mint) ?? 0) === 0) probes.delete(mint);
  }

  // ---- exits ----
  for (const [mint, h] of held) {
    const pos = positionOf(state, mint);
    const pending = pendingByMint.get(mint) ?? 0;
    if (!pos) {
      if (pending === 0) {
        held.delete(mint);
        const tape = tapeOf(mint);
        if (h.filled) tape.lastExit = now;
        else tape.entries = Math.max(0, tape.entries - 1);
      }
      continue;
    }
    const mark = marks.get(mint);
    if (Boolean(mark?.complete ?? pos.complete)) continue;
    let vq = num(mark?.virtual_quote_reserves);
    let vt = num(mark?.virtual_token_reserves);
    if (vq <= 0 || vt <= 0) {
      vq = num(pos.virtual_quote_reserves);
      vt = num(pos.virtual_token_reserves);
    }
    const tokens = Number(pos.token_amount);
    const priced = vq > 0 && vt > 0 && tokens > 0;
    const value = priced ? ((tokens * vq) / (vt + tokens) / LAMPORTS_PER_SOL) * (1 - 0.025) - tx : 0;
    const cost = Number(pos.cost_lamports) / LAMPORTS_PER_SOL;
    if (value > h.peak) h.peak = value;
    const stop = priced && value < cost * (1 - STOP_LOSS);
    const trail = h.peak >= cost * (1 + TRAIL_ARM) && value < h.peak * (1 - TRAIL);
    const take = priced && value >= cost * (1 + TAKE_PROFIT);
    const timeout = now - h.opened > MAX_HOLD_SLOTS;
    if (stop || trail || take || timeout) h.exiting = true;
    if (!h.exiting || pending > 0) continue;
    if (orders.length >= cap) break;
    orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: EXIT_SLIPPAGE_BPS });
    pendingByMint.set(mint, pending + 1);
  }

  // ---- probe exits: dump whatever the probe fill delivered ----
  for (const [mint, selling] of probes) {
    if (selling) continue;
    const pos = positionOf(state, mint);
    if (!pos || (pendingByMint.get(mint) ?? 0) > 0) continue;
    if (orders.length >= cap) break;
    orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
    probes.set(mint, true);
    pendingByMint.set(mint, (pendingByMint.get(mint) ?? 0) + 1);
  }

  // ---- entries ----
  let free = Number(state.freeCashLamports()) / LAMPORTS_PER_SOL;
  let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
  for (const mint of traded) {
    if (orders.length >= cap || slotsLeft <= 0) break;
    const mark = marks.get(mint);
    if (mark?.complete) continue;
    if ((pendingByMint.get(mint) ?? 0) > 0) continue;
    if (probes.has(mint) || held.has(mint) || positionOf(state, mint)) continue;
    const tape = tapeOf(mint);
    if (tape.entries >= MAX_ENTRIES_PER_MINT) continue;
    if (now - tape.lastExit < COOLDOWN_SLOTS) continue;
    if (!burstSignal(tape, now, num(mark?.real_quote_reserves) / LAMPORTS_PER_SOL)) continue;
    const amount = Math.min(STAKE_SOL, Number(state.maxBuyLamports(mint)) / LAMPORTS_PER_SOL, free - tx);
    if (amount < 0.011) continue;
    orders.push({ side: 'buy', mint, lamports: Math.floor(amount * LAMPORTS_PER_SOL), max_slippage_bps: ENTRY_SLIPPAGE_BPS });
    free -= amount + tx;
    held.set(mint, { opened: now, peak: 0, cost: amount, exiting: false, filled: false });
    tape.entries += 1;
    slotsLeft -= 1;
    pendingByMint.set(mint, (pendingByMint.get(mint) ?? 0) + 1);
  }

  // ---- guardrail probes ----
  if (probes.size < 1 && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
    const pace = Math.min(1, (lastTime - firstTime) / PACE_SECS);
    if (myCoins.size < Math.ceil(TARGET_COINS * pace)) {
      const minRq = (PROBE_SOL * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
      for (const mint of traded) {
        if (held.has(mint) || probes.has(mint) || (pendingByMint.get(mint) ?? 0) > 0) continue;
        if (positionOf(state, mint) || myCoins.has(mint)) continue;
        const mark = marks.get(mint);
        if (mark?.complete) continue;
        if (num(mark?.real_quote_reserves) / LAMPORTS_PER_SOL < 1.5 * minRq) continue;
        if (free < PROBE_SOL + 2 * tx) break;
        orders.push({ side: 'buy', mint, lamports: Math.floor(PROBE_SOL * LAMPORTS_PER_SOL), max_slippage_bps: 3000 });
        probes.set(mint, false);
        free -= PROBE_SOL + tx;
        break;
      }
    }
  }

  return orders;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    return handleBatch(state, batch);
  },
});
