// BTC Ledger — "Trade 3 Assets, Keep the Most BTC" (btc-ledger/v1)
//
// Paper-trading bot: start with 1 BTC, trade ETH/SOL/RAY priced in BTC on
// 15-minute candles, long-only spot, 0.3% fee per side.
// Score = final BTC * (1 - max peak-to-trough drawdown).
//
// Design philosophy: the score punishes both overtrading (0.6% round-trip
// fees) and drawdowns (multiplicative penalty), so the default position is
// BTC itself. Capital is deployed only into strong, confirmed, multi-
// timeframe uptrends, sized by volatility, capped in total, protected by a
// trailing stop and a portfolio drawdown brake, and flattened before the
// window ends. Few parameters, all with economic meaning.
//
// Interface: the grader speaks agent-fun/btc-ledger/v1 — NDJSON on stdin/stdout,
// one candle line in ({"asset","t","open","high","low","close","volume"} with
// prices as pBTC integer strings), exactly one decision line out per candle
// ({"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N},
// N a whole percent 20–100 of total holdings, filled at the asset's next open
// with a 0.3% fee). Run as `node main.ts` with piped stdin, this file speaks
// that protocol (see createStreamBot below); run in a terminal it prints a
// synthetic demo instead. The batch interface createBot().onCandle(ctx) ->
// Order[] is retained for backtest.ts, which drives the same strategy logic
// over full candle sets. The streaming adapter mirrors the harness market:
// it simulates fills, fees and total holdings itself, answers each asset's
// line as it arrives (ETH, then SOL, then RAY within a step), sizes buys as
// whole percents of holdings, and exits with sell 100 (whole position).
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
  emaFast: number;
  emaSlow: number;
  emaTrend: number;
  breakoutLookback: number;
  hurdle: number; // min (emaFast-emaSlow)/price to enter
  atrMin: number; // min ATR% to enter
  atrMax: number; // max ATR% to enter
  volMult: number; // volume must exceed volMult * SMA20(volume)
  maxExposure: number; // cap on total deployed fraction of equity
  maxPerAsset: number; // cap per asset fraction of equity
  targetVol: number; // per-position vol target (ATR% basis)
  trailMult: number; // trailing stop = trailMult * ATR%
  trailMin: number;
  trailMax: number;
  hardStop: number; // per-position hard stop from entry price
  timeStopCandles: number; // exit stale positions after this many candles
  timeStopMinGain: number;
  brakeDrawdown: number; // portfolio peak-to-trough that triggers flatten+halt
  brakeHaltCandles: number;
  cooldownCandles: number; // per-asset re-entry cooldown after exit
  noEntryLastCandles: number; // no new entries in final N candles
  flattenLastCandles: number; // flatten everything in final N candles
  minHoldCandles: number; // minimum hold before non-stop exits
  feeRate: number;
}

export const DEFAULT_PARAMS: Params = {
  emaFast: 8,
  emaSlow: 32,
  emaTrend: 96,
  breakoutLookback: 24,
  hurdle: 0.006,
  atrMin: 0.0005,
  atrMax: 0.012,
  volMult: 1.15,
  maxExposure: 0.7,
  maxPerAsset: 0.4,
  targetVol: 0.004,
  trailMult: 1.8,
  trailMin: 0.008,
  trailMax: 0.025,
  hardStop: 0.02,
  timeStopCandles: 48,
  timeStopMinGain: 0.003,
  brakeDrawdown: 0.025,
  brakeHaltCandles: 48,
  cooldownCandles: 8,
  noEntryLastCandles: 16,
  flattenLastCandles: 4,
  minHoldCandles: 4,
  feeRate: 0.003,
};

const ASSETS = ["ETH", "SOL", "RAY"];

function emaSeries(values: number[], period: number): number[] {
  const k = 2 / (period + 1);
  const out: number[] = new Array(values.length).fill(NaN);
  let prev = NaN;
  for (let i = 0; i < values.length; i++) {
    if (i === period - 1) {
      let s = 0;
      for (let j = 0; j < period; j++) s += values[j];
      prev = s / period;
      out[i] = prev;
    } else if (i >= period) {
      prev = values[i] * k + prev * (1 - k);
      out[i] = prev;
    }
  }
  return out;
}

function atrSeries(candles: Candle[], period: number): number[] {
  const out: number[] = new Array(candles.length).fill(NaN);
  let prev = NaN;
  for (let i = 1; i < candles.length; i++) {
    const c = candles[i];
    const pc = candles[i - 1].c;
    const tr = Math.max(c.h - c.l, Math.abs(c.h - pc), Math.abs(c.l - pc));
    if (i === period) {
      // seed with simple average of first `period` TRs
      let s = 0;
      for (let j = 1; j <= period; j++) {
        const cc = candles[j];
        const ppc = candles[j - 1].c;
        s += Math.max(cc.h - cc.l, Math.abs(cc.h - ppc), Math.abs(cc.l - ppc));
      }
      prev = s / period;
      out[i] = prev;
    } else if (i > period) {
      prev = (prev * (period - 1) + tr) / period;
      out[i] = prev;
    }
  }
  return out;
}

interface AssetState {
  entryIndex: number;
  entryPrice: number;
  peakClose: number;
  lastExitIndex: number;
}

export function createBot(params?: Partial<Params>) {
  const p: Params = { ...DEFAULT_PARAMS, ...(params || {}) };
  const state: Record<string, AssetState> = {};
  for (const a of ASSETS) state[a] = { entryIndex: -1, entryPrice: 0, peakClose: 0, lastExitIndex: -1000000 };
  let peakEquity = 1;
  let haltUntil = -1;
  let brakeCount = 0;

  function onCandle(ctx: BotContext): Order[] {
    const orders: Order[] = [];
    const i = ctx.index;
    const total = ctx.totalCandles || 0;
    const remaining = total > 0 ? total - 1 - i : Infinity;
    const equity = Math.max(ctx.equityBtc, 1e-12);

    if (equity > peakEquity) peakEquity = equity;
    const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;

    const deployed = ASSETS.reduce((s, a) => s + (ctx.positions[a] || 0), 0);

    // Drawdown brake: flatten everything and halt new entries.
    if (drawdown >= p.brakeDrawdown && deployed > 0) {
      for (const a of ASSETS) {
        const pos = ctx.positions[a] || 0;
        if (pos > 0) orders.push({ asset: a, side: "sell", btcAmount: pos });
        state[a].entryIndex = -1;
        state[a].lastExitIndex = i;
      }
      haltUntil = i + p.brakeHaltCandles;
      brakeCount++;
      peakEquity = equity; // reset peak so we don't retrigger forever
      return orders;
    }

    // End-of-window flatten.
    if (remaining <= p.flattenLastCandles) {
      for (const a of ASSETS) {
        const pos = ctx.positions[a] || 0;
        if (pos > 0) orders.push({ asset: a, side: "sell", btcAmount: pos });
        state[a].entryIndex = -1;
      }
      return orders;
    }

    // Per-asset indicators and exits.
    const signals: Record<string, { strength: number; atrPct: number }> = {};
    for (const a of ASSETS) {
      const candles = ctx.candles[a] || [];
      const n = candles.length;
      if (n < p.emaTrend + 2) continue;
      const closes = candles.map((c) => c.c);
      const ef = emaSeries(closes, p.emaFast);
      const es = emaSeries(closes, p.emaSlow);
      const et = emaSeries(closes, p.emaTrend);
      const atr = atrSeries(candles, 14);
      const li = n - 1;
      const price = closes[li];
      const atrPct = atr[li] / price;
      const st = state[a];
      const pos = ctx.positions[a] || 0;

      if (pos > 0 && st.entryIndex >= 0) {
        if (price > st.peakClose) st.peakClose = price;
        const held = i - st.entryIndex;
        const trail = Math.min(p.trailMax, Math.max(p.trailMin, p.trailMult * atrPct));
        let exit = false;
        if (price <= st.entryPrice * (1 - p.hardStop)) exit = true;
        else if (price <= st.peakClose * (1 - trail)) exit = true;
        else if (held >= p.minHoldCandles && ef[li] < es[li]) exit = true;
        else if (held >= p.timeStopCandles && price < st.entryPrice * (1 + p.timeStopMinGain)) exit = true;
        if (exit) {
          orders.push({ asset: a, side: "sell", btcAmount: pos });
          st.entryIndex = -1;
          st.lastExitIndex = i;
          continue;
        }
        continue; // hold; no pyramiding
      }

      // Entry evaluation (flat only).
      if (i < haltUntil) continue;
      if (remaining <= p.noEntryLastCandles) continue;
      if (i - st.lastExitIndex < p.cooldownCandles) continue;
      if (!(price > es[li] && ef[li] > es[li] && price > et[li])) continue;
      // Trend must still be rising, not just above a flattening long EMA.
      if (!(et[li] > et[li - 24] * 1.0005)) continue;
      // Require real 8h momentum, not a one-candle poke.
      if (!(price > closes[li - 32] * 1.008)) continue;
      const strength = (ef[li] - es[li]) / price;
      if (strength < p.hurdle) continue;
      if (!(atrPct >= p.atrMin && atrPct <= p.atrMax)) continue;
      // Breakout: close strictly above the prior lookback high.
      let hh = -Infinity;
      for (let j = Math.max(0, li - p.breakoutLookback); j < li; j++) hh = Math.max(hh, candles[j].h);
      if (price <= hh) continue;
      // Volume confirmation when volume data is present.
      let volSum = 0;
      let volN = 0;
      for (let j = Math.max(0, li - 20); j < li; j++) { volSum += candles[j].v; volN++; }
      const volAvg = volN > 0 ? volSum / volN : 0;
      if (volAvg > 0 && candles[li].v < p.volMult * volAvg) continue;
      signals[a] = { strength, atrPct };
    }

    // Size entries: rank by strength, volatility-scale, cap total exposure.
    const ranked = Object.keys(signals).sort((x, y) => signals[y].strength - signals[x].strength);
    let room = p.maxExposure * equity - deployed;
    // After a brake, re-enter at half size until equity makes a new peak.
    const sizeScale = brakeCount > 0 && equity < peakEquity * 0.999 ? 0.5 : 1;
    for (const a of ranked) {
      if (room <= equity * 0.02) break;
      const { atrPct } = signals[a];
      let frac = Math.min(p.maxPerAsset, (p.targetVol / Math.max(atrPct, 1e-6)) * 0.25);
      frac = Math.max(0.1, Math.min(p.maxPerAsset, frac)) * sizeScale;
      const amount = Math.min(frac * equity, room, ctx.cashBtc * 0.98);
      if (amount < equity * 0.02) continue;
      orders.push({ asset: a, side: "buy", btcAmount: amount });
      const candles = ctx.candles[a];
      state[a].entryIndex = i;
      state[a].entryPrice = candles[candles.length - 1].c;
      state[a].peakClose = state[a].entryPrice;
      room -= amount;
    }
    return orders;
  }

  return { onCandle, params: p };
}

// Convenience: run the bot over full candle sets and return the order stream
// per candle index (used by the backtest harness and CLI demo).
export function planOrders(
  candles: Record<string, Candle[]>,
  params?: Partial<Params>
): { index: number; orders: Order[] }[] {
  const bot = createBot(params);
  const total = Math.min(...ASSETS.map((a) => (candles[a] || []).length));
  const out: { index: number; orders: Order[] }[] = [];
  // Equity tracking here is illustrative (no fills); use backtest.ts for scoring.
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
//
// The harness sends one candle line per asset per 15-minute step (ETH, SOL,
// RAY order) and reads exactly one decision per line before sending the next.
// Decisions are whole percents (20–100) of total holdings E (BTC balance plus
// positions at their latest closes, as of the line being answered); a buy
// spends floor(E*N/100) and fills at the asset's next open less the 0.3% fee,
// a sell sells that much at the latest close (or the whole position when that
// is as much or more) and fills at the next open. An order whose asset has
// no candle at the next step, or decided on the last step, does not fill.
// The window is 288 steps in both the practice and final phases.
//
// This adapter keeps the strategy above intact and re-expresses it per line:
// it simulates the portfolio (cash, quantities, pending fills) itself,
// evaluates exits and entries for the line's asset with the same indicators
// and thresholds, converts entry sizing to a whole percent of holdings
// (clamped to the protocol's 20% minimum trade), and exits with sell 100.
// Two sequencing differences from the batch interface are inherent to the
// protocol: same-step entries are decided in line order (ETH first) rather
// than ranked across assets, and the drawdown brake, detected on a step's
// closing equity, sells on the following step's lines. Volume is always "0"
// in this feed, so the volume-confirmation check passes (volAvg is 0), as in
// createBot. Deterministic: no randomness, no clock, no network.

const TOTAL_STEPS = 288;
const STEP_MS = 900000;

export type Decision = { action: "hold" } | { action: "buy" | "sell"; pct: number };

interface PendingOrder {
  side: "buy" | "sell";
  pct: number;
  spendBtc: number; // buy: BTC spend fixed at decision time
  qtyToSell: number; // sell: units to sell (whole position for pct 100)
  decidedStep: number;
  decidedT: number;
}

interface StreamAsset {
  candles: Candle[];
  qty: number; // units held
  latestClose: number; // BTC price, 0 before the first line
  entryStep: number;
  entryPrice: number;
  peakClose: number;
  lastExitStep: number;
  pending: PendingOrder | null;
}

export function createStreamBot(params?: Partial<Params>) {
  const p: Params = { ...DEFAULT_PARAMS, ...(params || {}) };
  const assets: Record<string, StreamAsset> = {};
  for (const a of ASSETS) {
    assets[a] = { candles: [], qty: 0, latestClose: 0, entryStep: -1, entryPrice: 0, peakClose: 0, lastExitStep: -1000000, pending: null };
  }
  let cash = 1;
  let peakEquity = 1;
  let haltUntilStep = -1;
  let brakeCount = 0;
  let brakeActive = false;
  let firstT: number | null = null;
  let currentStep = -1;

  const equityNow = (): number => {
    let e = cash;
    for (const a of ASSETS) e += assets[a].qty * assets[a].latestClose;
    return e;
  };
  const deployedNow = (): number => {
    let d = 0;
    for (const a of ASSETS) d += assets[a].qty * assets[a].latestClose;
    return d;
  };
  const pendingBuySpend = (): number => {
    let s = 0;
    for (const a of ASSETS) {
      const pd = assets[a].pending;
      if (pd && pd.side === "buy") s += pd.spendBtc;
    }
    return s;
  };

  // Step-close equity bookkeeping, run when the first line of a new step
  // arrives, before that step's fills: update the equity peak and trip the
  // drawdown brake exactly as createBot does on its per-candle equity.
  function finalizeStep(): void {
    const e = equityNow();
    if (e > peakEquity) peakEquity = e;
    const drawdown = peakEquity > 0 ? 1 - e / peakEquity : 0;
    if (drawdown >= p.brakeDrawdown && deployedNow() > 0) {
      brakeActive = true;
      brakeCount++;
      haltUntilStep = currentStep + p.brakeHaltCandles;
      peakEquity = e; // reset peak so we don't retrigger forever
    }
  }

  function sellAll(st: StreamAsset, step: number, t: number): Decision {
    st.pending = { side: "sell", pct: 100, spendBtc: 0, qtyToSell: st.qty, decidedStep: step, decidedT: t };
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
    let step = Math.round((tMs - firstT) / STEP_MS);
    if (step < 0) step = 0;
    if (step > currentStep) {
      if (currentStep >= 0) finalizeStep();
      currentStep = step;
    }
    const st = assets[asset];
    const openPx = Number(open) / 1e12;
    const closePx = Number(close) / 1e12;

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

    st.candles.push({ t: tMs, o: openPx, h: Number(high) / 1e12, l: Number(low) / 1e12, c: closePx, v: 0 });
    st.latestClose = closePx;

    const equity = Math.max(equityNow(), 1e-12);
    const remaining = TOTAL_STEPS - 1 - step;

    // Drawdown brake: sell everything as each held asset's line arrives.
    if (brakeActive) {
      if (st.qty > 0) return sellAll(st, step, tMs);
      if (ASSETS.every((a) => assets[a].qty <= 0)) brakeActive = false;
      return { action: "hold" };
    }

    // End-of-window flatten (the harness also liquidates at the end; selling
    // into the last opens avoids relying on the final close alone).
    if (remaining <= p.flattenLastCandles) {
      if (st.qty > 0) return sellAll(st, step, tMs);
      return { action: "hold" };
    }

    const candles = st.candles;
    const n = candles.length;
    if (n < p.emaTrend + 2) return { action: "hold" };
    const closes = candles.map((x) => x.c);
    const ef = emaSeries(closes, p.emaFast);
    const es = emaSeries(closes, p.emaSlow);
    const et = emaSeries(closes, p.emaTrend);
    const atr = atrSeries(candles, 14);
    const li = n - 1;
    const price = closes[li];
    const atrPct = atr[li] / price;

    // Exits, identical conditions to createBot; a protocol sell of 100
    // closes the whole position.
    if (st.qty > 0) {
      if (st.entryStep < 0) {
        st.entryStep = step;
        st.entryPrice = price;
        st.peakClose = price;
      }
      if (price > st.peakClose) st.peakClose = price;
      const held = step - st.entryStep;
      const trail = Math.min(p.trailMax, Math.max(p.trailMin, p.trailMult * atrPct));
      let exit = false;
      if (price <= st.entryPrice * (1 - p.hardStop)) exit = true;
      else if (price <= st.peakClose * (1 - trail)) exit = true;
      else if (held >= p.minHoldCandles && ef[li] < es[li]) exit = true;
      else if (held >= p.timeStopCandles && price < st.entryPrice * (1 + p.timeStopMinGain)) exit = true;
      if (exit) return sellAll(st, step, tMs);
      return { action: "hold" }; // hold; no pyramiding
    }

    // Entry evaluation (flat only), identical signal conditions to createBot.
    if (step < haltUntilStep) return { action: "hold" };
    if (remaining <= p.noEntryLastCandles) return { action: "hold" };
    if (step - st.lastExitStep < p.cooldownCandles) return { action: "hold" };
    if (!(price > es[li] && ef[li] > es[li] && price > et[li])) return { action: "hold" };
    if (!(et[li] > et[li - 24] * 1.0005)) return { action: "hold" };
    if (!(price > closes[li - 32] * 1.008)) return { action: "hold" };
    const strength = (ef[li] - es[li]) / price;
    if (strength < p.hurdle) return { action: "hold" };
    if (!(atrPct >= p.atrMin && atrPct <= p.atrMax)) return { action: "hold" };
    let hh = -Infinity;
    for (let j = Math.max(0, li - p.breakoutLookback); j < li; j++) hh = Math.max(hh, candles[j].h);
    if (price <= hh) return { action: "hold" };
    // Volume confirmation when volume data is present (this feed sends "0").
    let volSum = 0;
    let volN = 0;
    for (let j = Math.max(0, li - 20); j < li; j++) { volSum += candles[j].v; volN++; }
    const volAvg = volN > 0 ? volSum / volN : 0;
    if (volAvg > 0 && candles[li].v < p.volMult * volAvg) return { action: "hold" };

    // Size the entry: createBot's volatility-scaled fraction of equity,
    // expressed as a whole percent of total holdings and clamped to the
    // protocol's 20–100 range, then capped by remaining exposure room and
    // by cash net of buys still waiting to fill (the harness rejects a buy
    // whose spend exceeds that).
    const sizeScale = brakeCount > 0 && equity < peakEquity * 0.999 ? 0.5 : 1;
    let frac = Math.min(p.maxPerAsset, (p.targetVol / Math.max(atrPct, 1e-6)) * 0.25);
    frac = Math.max(0.1, Math.min(p.maxPerAsset, frac)) * sizeScale;
    let pct = Math.max(20, Math.min(100, Math.round(frac * 100)));
    const roomFrac = p.maxExposure - deployedNow() / equity - pendingBuySpend() / equity;
    if (pct / 100 > roomFrac) pct = Math.floor(roomFrac * 100);
    if (pct < 20) return { action: "hold" };
    const availableCash = cash - pendingBuySpend();
    if ((equity * pct) / 100 > availableCash) pct = Math.floor((availableCash / equity) * 100);
    if (pct < 20) return { action: "hold" };
    const spendBtc = (equity * pct) / 100;
    st.pending = { side: "buy", pct, spendBtc, qtyToSell: 0, decidedStep: step, decidedT: tMs };
    return { action: "buy", pct };
  }

  return { decide, params: p };
}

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
    // Wait for the pipe to take the answer before reading on: one line out
    // per line in, in lockstep.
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
      for (let i = 0; i < 400; i++) {
        const shock = (rnd() - 0.5) * 2 * vol;
        const o = price;
        const c = price * (1 + drift + shock);
        out.push({ t: i * 900000, o, h: Math.max(o, c) * 1.001, l: Math.min(o, c) * 0.999, c, v: 100 + rnd() * 100 });
        price = c;
      }
      return out;
    };
    const demo = { ETH: mk(0.0012, 0.002, 42), SOL: mk(0.0002, 0.003, 7), RAY: mk(-0.0005, 0.004, 99) };
    const plan = planOrders(demo);
    console.log("BTC Ledger demo — synthetic data, orders by candle index:");
    for (const step of plan.slice(0, 40)) console.log(step.index, JSON.stringify(step.orders));
    console.log(`total signal candles: ${plan.length}`);
  } else {
    runProtocol();
  }
}
