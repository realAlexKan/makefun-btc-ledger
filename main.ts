// BTC Ledger — "Trade 3 Assets, Keep the Most BTC" (btc-ledger/v1), v2.
//
// Paper-trading bot: start with 1 BTC, trade ETH/SOL/RAY priced in BTC on
// 15-minute candles, long-only spot, 0.3% fee per side.
// Score = final BTC * (1 - max peak-to-trough drawdown).
//
// Design (v2): the graded window is a future 72h window with no warmup
// candles, and only the top places pay, so the bot is built to (a) detect a
// trend within the first hours using close-based momentum, (b) probe with a
// tight stop, add to full size only after the position proves itself, then
// hold through ordinary pullbacks with catastrophic-only exits, and
// (c) grind small mean-reversion probes in range conditions when no trend
// is present. All indicators are close-based: this feed's highs/lows are
// widened ratio extremes (asset high over BTC low), so high/low ATR and
// high-breakouts are miscalibrated for it; close-to-close volatility and
// close breakouts are used instead. Drawdown is budgeted explicitly:
// probe sizes shrink after losing probes, entries stop at a 5.5% equity
// drawdown, and stale probes are exited so a late-window trend can still
// be taken at size.
//
// Interface: agent-fun/btc-ledger/v1 — NDJSON on stdin/stdout, one candle
// line in ({"asset","t","open","high","low","close","volume"} with prices
// as pBTC integer strings), exactly one decision line out per candle
// ({"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N},
// N a whole percent 20–100 of total holdings, filled at the asset's next
// open with a 0.3% fee). The bot simulates the harness market itself
// (cash, quantities, pending fills at next opens, orders rejected when the
// asset skips a step) so its sizing tracks the grader's. A batch interface
// (createBot().onCandle) drives the same logic for backtest.ts.
//
// Deterministic, no network, no randomness. Erasable-syntax TypeScript only.

export interface Candle {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

export interface Order {
  asset: string;
  side: string; // "buy" | "sell"
  btcAmount: number;
}

export interface BotContext {
  index: number;
  totalCandles?: number;
  candles: Record<string, Candle[]>;
  equityBtc: number;
  cashBtc: number;
  positions: Record<string, number>; // current position value in BTC per asset
}

export interface Params {
  // trend entry
  minHist: number; // min candles before trend entries
  retShortThr: number; // 24-step return must exceed this
  retMidThr: number; // 48-step return must exceed this
  ret96MinEntry: number; // 96-step return must exceed this (-1 disables)
  emaGate: number; // price must be above this EMA
  requireBreakout: boolean; // require close above prior breakoutLook closes
  breakoutLook: number;
  breadthMin: number; // min assets with ret48 > breadthRet (0 disables)
  breadthRet: number;
  soloRetMid: number; // breadth waived when own ret48 exceeds this
  rankMargin: number; // enter only if own ret48 is within this of the best
  volMax: number; // max close-based 15m vol (sd of log returns) to enter
  // sizing
  probeBase: number; // initial trend position, % of holdings
  probeStrong: number; // initial size when ret48 > strongRetMid
  strongRetMid: number;
  lateStrongBoost: boolean; // strong size becomes 100 in the final 120 steps
  lossShrink: number; // probe size multiplier per prior losing probe
  maxProbes: number; // max trend probes per window
  // trend exits / adds
  probeStop: number; // stop before the add, from entry
  addProfit: number; // add when profit exceeds this...
  addRetMid: number; // ...and ret48 exceeds this...
  addMinHeld: number; // ...after at least this many steps...
  addWithin: number; // ...and within this many steps of entry
  hardStop: number; // stop after the add, from average entry
  profitLockGain: number; // profit lock arms above this peak gain
  profitLockGiveback: number; // exit if price falls this far below peak close
  staleSteps: number; // exit positions older than this with profit < staleMinGain
  staleMinGain: number;
  switchMargin: number; // switch when another asset's ret48 leads by this
  // drawdown budget
  ddNoEntry: number; // no new entries at/above this equity drawdown
  cooldown: number; // per-asset re-entry cooldown after exit
  // mean-reversion probes (range conditions only)
  mrEnabled: boolean;
  mrDip: number; // buy when price < EMA(mrEma) * (1 - mrDip)
  mrSize: number;
  mrTake: number; // take profit
  mrStop: number;
  mrMaxHold: number;
  mrVolMax: number;
  mrRet96Min: number; // only when ret96 above this (not a downtrend)
  mrMaxTrades: number;
  mrLossBudget: number; // stop MR after this cumulative loss (fraction of equity)
  mrEma: number;
  // window management
  noEntryLast: number; // no new entries in final N steps
  flattenLast: number; // flatten in final N steps
  feeRate: number;
}

export const DEFAULT_PARAMS: Params = {
  minHist: 16,
  retShortThr: 0.01,
  retMidThr: 0.012,
  ret96MinEntry: -1,
  emaGate: 21,
  requireBreakout: true,
  breakoutLook: 48,
  breadthMin: 2,
  breadthRet: 0.005,
  soloRetMid: 0.025,
  rankMargin: 0.003,
  volMax: 0.009,
  probeBase: 65,
  probeStrong: 85,
  strongRetMid: 0.03,
  lateStrongBoost: true,
  lossShrink: 0.85,
  maxProbes: 4,
  probeStop: 0.03,
  addProfit: 0.012,
  addRetMid: 0.025,
  addMinHeld: 6,
  addWithin: 48,
  hardStop: 0.05,
  profitLockGain: 0.05,
  profitLockGiveback: 0.04,
  staleSteps: 64,
  staleMinGain: 0.005,
  switchMargin: 0.02,
  ddNoEntry: 0.055,
  cooldown: 6,
  mrEnabled: true,
  mrDip: 0.012,
  mrSize: 30,
  mrTake: 0.011,
  mrStop: 0.016,
  mrMaxHold: 36,
  mrVolMax: 0.0055,
  mrRet96Min: -0.02,
  mrMaxTrades: 4,
  mrLossBudget: 0.015,
  mrEma: 32,
  noEntryLast: 6,
  flattenLast: 2,
  feeRate: 0.003,
};

const ASSETS = ["ETH", "SOL", "RAY"];
const TOTAL_STEPS = 288;
const STEP_MS = 900000;

export type Decision = { action: "hold" } | { action: "buy" | "sell"; pct: number };

interface Bar { o: number; h: number; l: number; c: number }

function closesOf(bars: Bar[]): number[] { return bars.map((b) => b.c); }

function retOver(cs: number[], look: number): number {
  const n = cs.length;
  const L = Math.min(look, n - 1);
  if (L < 1) return 0;
  return cs[n - 1] / cs[n - 1 - L] - 1;
}

// Recursive EMA seeded at the first close, so it is defined from the start
// of the window (the graded window has no warmup candles).
function emaLast(cs: number[], period: number): number {
  if (!cs.length) return NaN;
  const k = 2 / (period + 1);
  let e = cs[0];
  for (let i = 1; i < cs.length; i++) e = cs[i] * k + e * (1 - k);
  return e;
}

// Close-to-close volatility: sd of the last `look` log returns. Used
// instead of high/low ATR because this feed's highs/lows are widened
// ratio extremes, which inflate ATR several-fold over close volatility.
function volClose(cs: number[], look = 32): number {
  const n = cs.length;
  const L = Math.min(look, n - 1);
  if (L < 4) return NaN;
  const rs: number[] = [];
  for (let i = n - L; i < n; i++) rs.push(Math.log(cs[i] / cs[i - 1]));
  const m = rs.reduce((s, v) => s + v, 0) / rs.length;
  return Math.sqrt(rs.reduce((s, v) => s + (v - m) ** 2, 0) / rs.length);
}

function closeBreakout(cs: number[], look: number): boolean {
  const n = cs.length;
  const L = Math.min(look, n - 1);
  if (L < 2) return false;
  let hh = -Infinity;
  for (let j = n - 1 - L; j < n - 1; j++) hh = Math.max(hh, cs[j]);
  return cs[n - 1] > hh;
}

interface PendingOrder {
  side: "buy" | "sell";
  pct: number;
  spendBtc: number; // buy: BTC spend fixed at decision time
  qtyToSell: number; // sell: units to sell (whole position)
  decidedStep: number;
  decidedT: number;
}

interface StreamAsset {
  bars: Bar[];
  qty: number;
  latestClose: number;
  entryStep: number; // step of latest buy fill
  entryPrice: number;
  peakClose: number;
  lastExitStep: number;
  pending: PendingOrder | null;
}

export function createStreamBot(params?: Partial<Params>) {
  const p: Params = { ...DEFAULT_PARAMS, ...(params || {}) };
  const assets: Record<string, StreamAsset> = {};
  for (const a of ASSETS) {
    assets[a] = { bars: [], qty: 0, latestClose: 0, entryStep: -1, entryPrice: 0, peakClose: 0, lastExitStep: -1000000, pending: null };
  }
  let cash = 1;
  let peakEquity = 1;
  let firstT: number | null = null;
  let currentStep = -1;
  let lastFinalized = -1;
  let probesUsed = 0;
  let losingProbes = 0;
  let mrTrades = 0;
  let mrPnl = 0;
  const avgEntry: Record<string, number> = { ETH: 0, SOL: 0, RAY: 0 };
  const entryStep0: Record<string, number> = { ETH: -1, SOL: -1, RAY: -1 };
  const added: Record<string, boolean> = { ETH: false, SOL: false, RAY: false };
  const kind: Record<string, string> = { ETH: "", SOL: "", RAY: "" }; // "trend" | "mr"
  const entryEquity: Record<string, number> = { ETH: 1, SOL: 1, RAY: 1 };

  const equityNow = (): number => {
    let e = cash;
    for (const a of ASSETS) e += assets[a].qty * assets[a].latestClose;
    return e;
  };
  const pendingBuySpend = (): number => {
    let s = 0;
    for (const a of ASSETS) {
      const pd = assets[a].pending;
      if (pd && pd.side === "buy") s += pd.spendBtc;
    }
    return s;
  };
  const ret48Of = (a: string): number => retOver(closesOf(assets[a].bars), 48);
  const curDD = (): number => {
    const e = equityNow();
    return peakEquity > 0 ? Math.max(0, 1 - e / peakEquity) : 0;
  };

  function trendGate(a: string): boolean {
    const cs = closesOf(assets[a].bars);
    if (cs.length < p.minHist) return false;
    const price = cs[cs.length - 1];
    if (!(retOver(cs, 24) > p.retShortThr && retOver(cs, 48) > p.retMidThr)) return false;
    if (p.ret96MinEntry > -0.5 && !(retOver(cs, 96) > p.ret96MinEntry)) return false;
    if (!(price > emaLast(cs, p.emaGate))) return false;
    if (p.requireBreakout && !closeBreakout(cs, p.breakoutLook)) return false;
    const vol = volClose(cs, 32);
    if (!isNaN(vol) && vol > p.volMax) return false;
    if (p.breadthMin > 0) {
      let cnt = 0;
      for (const b of ASSETS) if (ret48Of(b) > p.breadthRet) cnt++;
      if (cnt < p.breadthMin && !(retOver(cs, 48) > p.soloRetMid)) return false;
    }
    const myR = ret48Of(a);
    for (const b of ASSETS) { if (b !== a && ret48Of(b) > myR + p.rankMargin) return false; }
    return true;
  }

  function buyPct(asset: string, pct: number, t: number): Decision {
    const st = assets[asset];
    const E = Math.max(equityNow(), 1e-12);
    let pc = Math.max(20, Math.min(100, Math.round(pct)));
    const avail = cash - pendingBuySpend();
    if ((E * pc) / 100 > avail) pc = Math.floor((avail / E) * 100);
    if (pc < 20) return { action: "hold" };
    st.pending = { side: "buy", pct: pc, spendBtc: (E * pc) / 100, qtyToSell: 0, decidedStep: currentStep, decidedT: t };
    return { action: "buy", pct: pc };
  }

  function sellAll(asset: string, t: number): Decision {
    const st = assets[asset];
    st.pending = { side: "sell", pct: 100, spendBtc: 0, qtyToSell: st.qty, decidedStep: currentStep, decidedT: t };
    return { action: "sell", pct: 100 };
  }

  function decide(line: string): Decision {
    let c: { asset?: unknown; t?: unknown; open?: unknown; high?: unknown; low?: unknown; close?: unknown };
    try {
      c = JSON.parse(line);
    } catch {
      return { action: "hold" };
    }
    if (c === null || typeof c !== "object") return { action: "hold" };
    const { asset, t, open, high, low, close } = c;
    const priceOk = (x: unknown): x is string => typeof x === "string" && /^[0-9]{1,20}$/.test(x);
    if (typeof asset !== "string" || !ASSETS.includes(asset) || !Number.isSafeInteger(t) || !priceOk(open) || !priceOk(high) || !priceOk(low) || !priceOk(close)) {
      return { action: "hold" };
    }
    const tMs = t as number;
    if (firstT === null) firstT = tMs;
    const prevStep = currentStep;
    let step = Math.round((tMs - firstT) / STEP_MS);
    if (step < 0) step = 0;
    currentStep = step;
    const st = assets[asset];
    const openPx = Number(open) / 1e12;
    const closePx = Number(close) / 1e12;

    const preQty = st.qty;
    const preCash = cash;
    // Fill this asset's pending order at this candle's open when this is the
    // very next step; an order whose asset skipped a step was rejected.
    if (st.pending !== null) {
      const pd = st.pending;
      if (pd.decidedStep === step - 1 && tMs === pd.decidedT + STEP_MS) {
        if (pd.side === "buy") {
          st.qty += (pd.spendBtc * (1 - p.feeRate)) / openPx;
          cash -= pd.spendBtc;
          st.entryStep = step;
          st.entryPrice = openPx;
          st.peakClose = openPx;
        } else {
          const sold = Math.min(pd.qtyToSell, st.qty);
          cash += sold * openPx * (1 - p.feeRate);
          st.qty -= sold;
          if (st.qty <= 1e-12) {
            st.qty = 0;
            st.entryStep = -1;
            st.lastExitStep = pd.decidedStep;
          }
        }
      }
      st.pending = null;
    }
    st.bars.push({ o: openPx, h: Number(high) / 1e12, l: Number(low) / 1e12, c: closePx });
    st.latestClose = closePx;

    // Bookkeeping on fills: average entry, position kind, realized PnL.
    if (st.qty > preQty && st.entryStep === step) {
      const addQty = st.qty - preQty;
      avgEntry[asset] = preQty > 0 ? (avgEntry[asset] * preQty + openPx * addQty) / st.qty : openPx;
      if (preQty === 0) { entryStep0[asset] = step; added[asset] = false; }
    }
    if (st.qty === 0 && preQty > 0) {
      const pnl = (cash - preCash) / entryEquity[asset];
      if (kind[asset] === "mr") mrPnl += pnl;
      else if (kind[asset] === "trend" && pnl < 0) losingProbes++;
      kind[asset] = "";
    }
    // Equity peak tracking at step transitions.
    if (step > prevStep && prevStep >= 0 && lastFinalized < prevStep) {
      lastFinalized = prevStep;
      const e = equityNow();
      if (e > peakEquity) peakEquity = e;
    }

    const remaining = TOTAL_STEPS - 1 - step;
    const cs = closesOf(st.bars);
    const n = cs.length;
    const price = closePx;

    if (st.qty > 0) {
      if (price > st.peakClose) st.peakClose = price;
      const entry = avgEntry[asset];
      const profit = price / entry - 1;
      const held = step - entryStep0[asset];
      if (kind[asset] === "mr") {
        const ema = emaLast(cs, p.mrEma);
        let exit = false;
        if (remaining <= p.flattenLast) exit = true;
        else if (price <= entry * (1 - p.mrStop)) exit = true;
        else if (price >= entry * (1 + p.mrTake)) exit = true;
        else if (price >= ema) exit = true;
        else if (held >= p.mrMaxHold) exit = true;
        else if (trendGate(asset)) { kind[asset] = "trend"; added[asset] = false; entryStep0[asset] = step; probesUsed++; }
        else if (ASSETS.some((b) => b !== asset && trendGate(b))) exit = true;
        if (exit) return sellAll(asset, tMs);
        if (kind[asset] === "trend") {
          // Promoted MR position: add toward strong size.
          const E = Math.max(equityNow(), 1e-12);
          const posFrac = (st.qty * price) / E;
          const addPct = Math.round((p.probeStrong / 100 - posFrac) * 100);
          added[asset] = true;
          if (addPct >= 20) return buyPct(asset, addPct, tMs);
        }
        return { action: "hold" };
      }
      // Trend position: catastrophic-only exits.
      const peakGain = st.peakClose / entry - 1;
      let exit = false;
      if (remaining <= p.flattenLast) exit = true;
      else if (!added[asset] && price <= entry * (1 - p.probeStop)) exit = true;
      else if (added[asset] && price <= entry * (1 - p.hardStop)) exit = true;
      else if (added[asset] && peakGain > p.profitLockGain && price < st.peakClose * (1 - p.profitLockGiveback)) exit = true;
      else if (held >= p.staleSteps && profit < p.staleMinGain) exit = true;
      else if (profit < 0.005 && held >= 16) {
        for (const b of ASSETS) {
          if (b === asset) continue;
          if (ret48Of(b) > ret48Of(asset) + p.switchMargin && trendGate(b)) { exit = true; break; }
        }
      }
      if (exit) return sellAll(asset, tMs);
      // Pyramid: add to full size once the probe proves itself.
      if (!added[asset] && remaining > p.noEntryLast && held >= p.addMinHeld && held <= p.addWithin && profit > p.addProfit && retOver(cs, 48) > p.addRetMid) {
        added[asset] = true;
        const E = Math.max(equityNow(), 1e-12);
        const posFrac = (st.qty * price) / E;
        const addPct = Math.round((1 - posFrac) * 100);
        if (addPct >= 20) return buyPct(asset, addPct, tMs);
        return { action: "hold" };
      }
      return { action: "hold" };
    }

    // Flat: trend entry first, then mean-reversion probe.
    if (remaining <= p.noEntryLast) return { action: "hold" };
    if (step - st.lastExitStep < p.cooldown) return { action: "hold" };
    if (ASSETS.some((a) => assets[a].qty > 0)) return { action: "hold" };
    if (curDD() >= p.ddNoEntry) return { action: "hold" };
    if (probesUsed < p.maxProbes && trendGate(asset)) {
      probesUsed++;
      kind[asset] = "trend";
      entryEquity[asset] = Math.max(equityNow(), 1e-12);
      const r48 = ret48Of(asset);
      const strongSize = p.lateStrongBoost && remaining < 120 ? 100 : p.probeStrong;
      let size = r48 > p.strongRetMid ? strongSize : p.probeBase;
      if (r48 <= p.strongRetMid) size *= Math.pow(p.lossShrink, losingProbes);
      return buyPct(asset, size, tMs);
    }
    if (p.mrEnabled && mrTrades < p.mrMaxTrades && mrPnl > -p.mrLossBudget && n >= p.mrEma + 2) {
      const ema = emaLast(cs, p.mrEma);
      const vol = volClose(cs, 32);
      if (price < ema * (1 - p.mrDip) && cs[n - 1] > cs[n - 2] && retOver(cs, 96) > p.mrRet96Min && (isNaN(vol) || vol <= p.mrVolMax)) {
        mrTrades++;
        kind[asset] = "mr";
        entryEquity[asset] = Math.max(equityNow(), 1e-12);
        return buyPct(asset, p.mrSize, tMs);
      }
    }
    return { action: "hold" };
  }

  return { decide, params: p };
}

// ---------------------------------------------------------------------------
// Batch adapter for backtest.ts: drives the stream bot candle by candle and
// expresses its decisions as Orders. The stream bot's own market simulation
// is authoritative for sizing; orders are sized from the caller's equity.
// ---------------------------------------------------------------------------

export function createBot(params?: Partial<Params>) {
  const stream = createStreamBot(params);
  let fedUpTo = -1;
  function onCandle(ctx: BotContext): Order[] {
    const orders: Order[] = [];
    const i = ctx.index;
    if (i <= fedUpTo) return orders;
    for (let s = fedUpTo + 1; s <= i; s++) {
      for (const a of ASSETS) {
        const c = ctx.candles[a][s];
        if (!c) continue;
        const line = JSON.stringify({
          asset: a, t: c.t,
          open: String(Math.max(1, Math.round(c.o * 1e12))),
          high: String(Math.max(1, Math.round(c.h * 1e12))),
          low: String(Math.max(1, Math.round(c.l * 1e12))),
          close: String(Math.max(1, Math.round(c.c * 1e12))),
          volume: "0",
        });
        const d = stream.decide(line);
        if (s === i) {
          if (d.action === "buy") orders.push({ asset: a, side: "buy", btcAmount: Math.min((ctx.equityBtc * d.pct) / 100, ctx.cashBtc) });
          else if (d.action === "sell") orders.push({ asset: a, side: "sell", btcAmount: ctx.positions[a] || 0 });
        }
      }
    }
    fedUpTo = i;
    return orders;
  }
  return { onCandle, params: stream.params };
}

export function planOrders(
  candles: Record<string, Candle[]>,
  params?: Partial<Params>
): { index: number; orders: Order[] }[] {
  const bot = createBot(params);
  const total = Math.min(...ASSETS.map((a) => (candles[a] || []).length));
  const out: { index: number; orders: Order[] }[] = [];
  for (let i = 0; i < total; i++) {
    const slice: Record<string, Candle[]> = {};
    for (const a of ASSETS) slice[a] = candles[a].slice(0, i + 1);
    const orders = bot.onCandle({ index: i, totalCandles: total, candles: slice, equityBtc: 1, cashBtc: 1, positions: {} });
    if (orders.length) out.push({ index: i, orders });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Streaming protocol runner (agent-fun/btc-ledger/v1).
// ---------------------------------------------------------------------------

/** Every line of stdin, split on "\n" alone and decoded as UTF-8. */
async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString("utf8");
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString("utf8");
}

async function runProtocol(): Promise<void> {
  const bot = createStreamBot();
  for await (const line of stdinLines()) {
    if (!process.stdout.write(`${JSON.stringify(bot.decide(line))}\n`)) {
      await new Promise<void>((resolve) => process.stdout.once("drain", resolve));
    }
  }
}

// Entry point: `node main.ts` with piped stdin (the grader) speaks the line
// protocol; in a terminal it runs a tiny synthetic demo. Importing this
// module (backtest.ts) runs neither.
const argv1 = typeof process !== "undefined" && process.argv ? process.argv[1] || "" : "";
if (argv1.endsWith("main.ts")) {
  if (process.stdin.isTTY) {
    const mk = (drift: number, vol: number, seed: number): Candle[] => {
      let s = seed;
      const rnd = () => { s = (s * 1103515245 + 12345) % 2147483648; return s / 2147483648; };
      const out: Candle[] = [];
      let price = 0.03;
      for (let i = 0; i < 288; i++) {
        const shock = (rnd() - 0.5) * 2 * vol;
        const o = price;
        const c = price * (1 + drift + shock);
        out.push({ t: 1796084100000 + i * STEP_MS, o, h: Math.max(o, c) * 1.001, l: Math.min(o, c) * 0.999, c, v: 0 });
        price = c;
      }
      return out;
    };
    const demo = { ETH: mk(0.0012, 0.002, 42), SOL: mk(0.0002, 0.003, 7), RAY: mk(-0.0005, 0.004, 99) };
    const plan = planOrders(demo);
    console.log("BTC Ledger v2 demo — synthetic data, orders by candle index:");
    for (const step of plan.slice(0, 40)) console.log(step.index, JSON.stringify(step.orders));
    console.log(`total signal candles: ${plan.length}`);
  } else {
    runProtocol();
  }
}
