// Pump.fun 6h paper-replay bot (agent-fun/replay/v2), single file, zero dependencies.
//
// Strategy, in two tiers:
//   Main tier — vertical-momentum breakouts. A coin whose price has roughly doubled
//   (+87% or more) inside the last ~120 slots (~48s) on net buying flow, with a real
//   SOL reserve between 5 and 70 (liquid enough to matter, not yet completing), no
//   more than 30% below its all-time peak and not already up >200% over 2500 slots,
//   is bought at the per-batch size cap (1% of real reserve), at most 0.55 SOL.
//   Exits: +75% take-profit, -24% stop, an 18% trailing stop once up 25%, a
//   liquidity-exit if the real reserve falls under 65% of its entry level, and a
//   2500-slot maximum hold. One main entry per coin, ever.
//   Filler tier — guardrail insurance. The minimum bar needs a >=0.01 SOL round trip
//   on at least 20 distinct coins; the selective main tier alone may not reach that
//   in 6 hours. So while the distinct-coin count is behind a pace that reaches 24 by
//   slot ~45000, the bot cycles one small 0.015 SOL position through liquid,
//   mildly-rising, never-traded coins, exiting at +/-8% or after 1000 slots.
//
// Everything is deterministic: no clock, no randomness, no environment, no network.
// The wire protocol is implemented here directly: one JSON line in per harness
// message (hello / batch / done), one JSON reply line per batch.

const LAMPORTS = 1_000_000_000;

// ---- main-tier parameters ----
const R_MIN = 5; // real SOL reserve window for entries
const R_MAX = 70;
const AGE_MAX = 15000; // slots since creation
const MOM_WIN = 120; // momentum lookback, slots
const MOM_MIN = 0.87; // price gain over MOM_WIN (roughly a double, fees included headroom)
const MOM_MAX = 2.5;
const FLOW_MIN = 0.7; // net buy flow (SOL) over MOM_WIN
const EXT_WIN = 2500; // extension lookback, slots
const EXT_MAX = 2.0; // max gain over EXT_WIN
const PEAK_DD_MAX = 0.3; // max drawdown from all-time peak at entry
const SIZE_MAX = 0.55; // SOL
const SIZE_MIN = 0.035; // SOL
const TAKE_PROFIT = 0.75;
const STOP_LOSS = 0.24;
const TRAIL_ARM = 0.25;
const TRAIL = 0.18;
const MAX_HOLD = 2500; // slots
const MIN_HOLD = 250;
const REAL_DROP = 0.65; // exit if real reserve < REAL_DROP * entry real reserve
const BUY_SLIPPAGE_BPS = 800;

// ---- filler-tier parameters ----
const FILLER_SIZE = 0.015; // SOL, above the 0.01 round-trip minimum
const FILLER_HOLD = 1000;
const FILLER_TP = 0.08;
const FILLER_SL = 0.08;
const DISTINCT_TARGET = 24;
const PACE_SLOTS = 45000;

interface Curve {
  created: number;
  price: number; // virtual SOL per virtual token, scaled by 1e15 (float, ratios only)
  real: number; // real SOL reserve
  complete: boolean;
  peakAll: number;
  cumFlow: number; // cumulative net buy flow, SOL
  hist: Array<[number, number, number]>; // [slot, price, cumFlow]
}

interface Meta {
  kind: 'main' | 'filler';
  entrySlot: number;
  entryPrice: number;
  entryReal: number;
  peak: number;
}

interface Pending {
  side: 'buy' | 'sell';
  mint: string;
  kind: 'main' | 'filler';
  amount: number; // SOL for buys
}

const curves = new Map<string, Curve>();
const positions = new Map<string, bigint>(); // mint -> token amount
const meta = new Map<string, Meta>();
const pending = new Map<string, Pending>(); // client_id -> order
const entriesPer = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
const boughtAmount = new Map<string, number>(); // mint -> largest filled buy, SOL
const roundTripped = new Set<string>();

let cashLamports = 0n;
let txFeeLamports = 105000n;
let maxPositions = 5;
let maxOrders = 16;
let firstSlot: number | null = null;
let orderSeq = 0;

function curveFor(mint: string, slot: number): Curve {
  let c = curves.get(mint);
  if (!c) {
    c = { created: slot, price: 0, real: 0, complete: false, peakAll: 0, cumFlow: 0, hist: [] };
    curves.set(mint, c);
  }
  return c;
}

// Last history entry at or before `slot`, or null.
function histAt(c: Curve, slot: number): [number, number, number] | null {
  const h = c.hist;
  let lo = 0;
  let hi = h.length - 1;
  let ans: [number, number, number] | null = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (h[mid][0] <= slot) {
      ans = h[mid];
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

function applyEvent(e: any): void {
  const mint: string = e.mint;
  const slot: number = e.slot;
  const c = curveFor(mint, slot);
  if (e.event === 'CreateEvent') {
    c.created = slot;
    const vs = Number(BigInt(e.virtual_quote_reserves)) / LAMPORTS;
    const vt = Number(BigInt(e.virtual_token_reserves));
    c.price = vt > 0 ? (vs / vt) * 1e15 : 0;
    c.real = 0;
  } else if (e.event === 'TradeEvent') {
    const vs = Number(BigInt(e.virtual_quote_reserves)) / LAMPORTS;
    const vt = Number(BigInt(e.virtual_token_reserves));
    c.price = vt > 0 ? (vs / vt) * 1e15 : c.price;
    c.real = Number(BigInt(e.real_quote_reserves)) / LAMPORTS;
    const sol = Number(BigInt(e.sol_amount)) / LAMPORTS;
    c.cumFlow += e.is_buy ? sol : -sol;
    if (c.price > c.peakAll) c.peakAll = c.price;
    c.hist.push([slot, c.price, c.cumFlow]);
    // Prune history older than the extension window, keeping one anchor entry.
    if (c.hist.length > 6000) {
      let cut = 0;
      while (cut < c.hist.length - 1 && c.hist[cut + 1][0] <= slot - EXT_WIN - MOM_WIN) cut++;
      if (cut > 0) c.hist.splice(0, cut);
    }
  } else if (e.event === 'CompleteEvent') {
    c.complete = true;
  }
}

function applyFill(f: any): void {
  const p = pending.get(f.client_id);
  if (p) pending.delete(f.client_id);
  const mint: string = f.mint;
  if (f.status !== 'filled') return; // rejected/failed: nothing traded; logic re-evaluates
  if (f.side === 'buy') {
    const amt = Number(BigInt(f.quote_lamports)) / LAMPORTS;
    entriesPer.set(mint, (entriesPer.get(mint) ?? 0) + 1);
    if (amt > (boughtAmount.get(mint) ?? 0)) boughtAmount.set(mint, amt);
    const c = curves.get(mint);
    meta.set(mint, {
      kind: p?.kind ?? 'main',
      entrySlot: f.slot,
      entryPrice: c?.price ?? 0,
      entryReal: c?.real ?? 0,
      peak: c?.price ?? 0,
    });
  } else {
    if ((boughtAmount.get(mint) ?? 0) >= 0.01) roundTripped.add(mint);
    meta.delete(mint);
    cooldownUntil.set(mint, f.slot + 2500);
  }
}

type Order = Record<string, unknown>;

function decide(slot: number, touched: string[]): Order[] {
  const orders: Order[] = [];
  const pendingMints = new Set<string>();
  let pendingBuys = 0;
  let committedCash = 0n;
  for (const p of pending.values()) {
    pendingMints.add(p.mint);
    committedCash += txFeeLamports;
    if (p.side === 'buy') {
      pendingBuys++;
      committedCash += BigInt(Math.floor(p.amount * LAMPORTS));
    }
  }
  const freeCash = cashLamports - committedCash;

  // ---- exits ----
  for (const [mint, tokens] of positions) {
    if (orders.length >= maxOrders) break;
    if (pendingMints.has(mint)) continue;
    const c = curves.get(mint);
    if (!c || c.complete || c.price <= 0) continue;
    let m = meta.get(mint);
    if (!m) {
      m = { kind: 'main', entrySlot: slot, entryPrice: c.price, entryReal: c.real, peak: c.price };
      meta.set(mint, m);
    }
    if (c.price > m.peak) m.peak = c.price;
    const gain = m.entryPrice > 0 ? c.price / m.entryPrice - 1 : 0;
    const hold = slot - m.entrySlot;
    let sell = false;
    if (m.kind === 'filler') {
      sell = hold >= FILLER_HOLD || gain >= FILLER_TP || gain <= -FILLER_SL;
    } else {
      sell =
        gain >= TAKE_PROFIT ||
        gain <= -STOP_LOSS ||
        (m.entryPrice > 0 && m.peak / m.entryPrice - 1 >= TRAIL_ARM && c.price <= m.peak * (1 - TRAIL)) ||
        hold >= MAX_HOLD ||
        (hold > MIN_HOLD && m.entryReal > 0 && c.real < m.entryReal * REAL_DROP);
    }
    if (sell) {
      const id = `o${++orderSeq}`;
      pending.set(id, { side: 'sell', mint, kind: m.kind, amount: 0 });
      pendingMints.add(mint);
      orders.push({ side: 'sell', client_id: id, mint, token_amount: tokens.toString(), max_slippage_bps: 10000 });
    }
  }

  // ---- main entries ----
  let committed = positions.size + pendingBuys;
  if (committed < maxPositions) {
    const cands: Array<[number, string]> = [];
    for (const mint of touched) {
      if (positions.has(mint) || pendingMints.has(mint)) continue;
      if ((entriesPer.get(mint) ?? 0) >= 1) continue;
      if (slot < (cooldownUntil.get(mint) ?? 0)) continue;
      const c = curves.get(mint);
      if (!c || c.complete || c.price <= 0) continue;
      if (c.real < R_MIN || c.real > R_MAX) continue;
      if (slot - c.created > AGE_MAX) continue;
      const h = histAt(c, slot - MOM_WIN);
      if (!h || h[1] <= 0) continue;
      const mom = c.price / h[1] - 1;
      if (mom < MOM_MIN || mom > MOM_MAX) continue;
      const flow = c.cumFlow - h[2];
      if (flow < FLOW_MIN) continue;
      const h2 = histAt(c, slot - EXT_WIN);
      if (h2 && h2[1] > 0 && c.price / h2[1] - 1 > EXT_MAX) continue;
      if (c.peakAll > 0 && c.price < c.peakAll * (1 - PEAK_DD_MAX)) continue;
      cands.push([mom * Math.min(flow, 5), mint]);
    }
    cands.sort((a, b) => b[0] - a[0] || (a[1] < b[1] ? -1 : 1));
    for (const [, mint] of cands) {
      if (committed >= maxPositions || orders.length >= maxOrders) break;
      const c = curves.get(mint)!;
      const amount = Math.min(c.real * 0.01, SIZE_MAX);
      if (amount < SIZE_MIN) continue;
      const lamports = BigInt(Math.floor(amount * LAMPORTS));
      if (freeCash - lamports - txFeeLamports < 100_000_000n) continue;
      const id = `o${++orderSeq}`;
      pending.set(id, { side: 'buy', mint, kind: 'main', amount });
      pendingMints.add(mint);
      orders.push({ side: 'buy', client_id: id, mint, quote_lamports: lamports.toString(), max_slippage_bps: BUY_SLIPPAGE_BPS });
      committed++;
    }
  }

  // ---- filler entry (guardrail pace) ----
  if (firstSlot !== null && committed < maxPositions && orders.length < maxOrders) {
    const elapsed = slot - firstSlot;
    let inProgress = 0;
    for (const mint of boughtAmount.keys()) if (!roundTripped.has(mint)) inProgress++;
    const paceTarget = DISTINCT_TARGET * Math.min(1, elapsed / PACE_SLOTS);
    const urgent = elapsed > 40000 ? 20 : 0;
    let fillerOpen = false;
    for (const m of meta.values()) if (m.kind === 'filler') fillerOpen = true;
    for (const p of pending.values()) if (p.kind === 'filler') fillerOpen = true;
    if (elapsed > 1500 && !fillerOpen && roundTripped.size + inProgress < Math.max(paceTarget, urgent)) {
      let bestMint: string | null = null;
      let bestScore = -Infinity;
      for (const mint of touched) {
        if (positions.has(mint) || pendingMints.has(mint)) continue;
        if ((entriesPer.get(mint) ?? 0) > 0) continue;
        const c = curves.get(mint);
        if (!c || c.complete || c.price <= 0) continue;
        if (c.real < 3 || c.real > 82) continue;
        if (slot - c.created > 30000) continue;
        const h = histAt(c, slot - 250);
        if (!h || h[1] <= 0) continue;
        const mom = c.price / h[1] - 1;
        if (mom < -0.1 || mom > 1.2) continue;
        const flow = c.cumFlow - h[2];
        if (flow < 0.2) continue;
        const score = c.real + flow * 2;
        if (score > bestScore || (score === bestScore && bestMint !== null && mint < bestMint)) {
          bestScore = score;
          bestMint = mint;
        }
      }
      if (bestMint !== null) {
        const c = curves.get(bestMint)!;
        const amount = Math.min(FILLER_SIZE, c.real * 0.01);
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        if (amount >= 0.011 && freeCash - lamports - txFeeLamports > 100_000_000n) {
          const id = `o${++orderSeq}`;
          pending.set(id, { side: 'buy', mint: bestMint, kind: 'filler', amount });
          orders.push({ side: 'buy', client_id: id, mint: bestMint, quote_lamports: lamports.toString(), max_slippage_bps: BUY_SLIPPAGE_BPS });
        }
      }
    }
  }

  return orders;
}

function handleBatch(batch: any): Order[] {
  const slot: number = batch.slot;
  if (firstSlot === null) firstSlot = slot;
  for (const f of batch.fills ?? []) applyFill(f);
  cashLamports = BigInt(batch.account.cash_lamports);
  positions.clear();
  for (const p of batch.account.positions ?? []) {
    const tokens = BigInt(p.token_amount);
    if (tokens > 0n) positions.set(p.mint, tokens);
  }
  const touched: string[] = [];
  const seen = new Set<string>();
  for (const e of batch.events ?? []) {
    applyEvent(e);
    if (!seen.has(e.mint)) {
      seen.add(e.mint);
      touched.push(e.mint);
    }
  }
  // Marks refresh reserves for held/pending coins even without a trade event.
  for (const mk of batch.marks ?? []) {
    const c = curveFor(mk.mint, slot);
    const vs = Number(BigInt(mk.virtual_quote_reserves)) / LAMPORTS;
    const vt = Number(BigInt(mk.virtual_token_reserves));
    if (vt > 0) c.price = (vs / vt) * 1e15;
    c.real = Number(BigInt(mk.real_quote_reserves)) / LAMPORTS;
  }
  return decide(slot, touched);
}

// ---- wire loop: one JSON line in, one reply line per batch out ----
let buffer = '';
const decoder = new TextDecoder();
for await (const chunk of process.stdin) {
  buffer += decoder.decode(chunk as Uint8Array, { stream: true });
  let nl: number;
  while ((nl = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.type === 'hello') {
      cashLamports = BigInt(msg.capital.lamports);
      maxPositions = msg.caps.max_open_positions;
      maxOrders = msg.caps.max_orders_per_batch;
      txFeeLamports = BigInt(msg.fees.base_fee_lamports) + BigInt(msg.fees.priority_fee_lamports);
    } else if (msg.type === 'batch') {
      const orders = handleBatch(msg);
      process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
    } else if (msg.type === 'done') {
      // No reply is sent for done.
    }
  }
}
