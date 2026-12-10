// Backtest harness for BTC Ledger (btc-ledger/v1 scoring).
// Score = final BTC * (1 - max peak-to-trough drawdown on close-marked equity).
// Execution: signals computed at candle close, filled at next candle open.
// Fees: 0.3% of traded BTC notional per side. Final liquidation at last close.
import { createBot, DEFAULT_PARAMS } from "./main.ts";
import type { Candle, Order, Params } from "./main.ts";
import { readFileSync, existsSync } from "node:fs";

const ASSETS = ["ETH", "SOL", "RAY"];
const FEE = 0.003;

interface SimResult {
  score: number;
  finalBtc: number;
  maxDrawdown: number;
  maxDrawdownIntrabar: number;
  trades: number;
  feesPaid: number;
  equityCurve: number[];
}

type DecideFn = (ctx: {
  index: number;
  totalCandles: number;
  candles: Record<string, Candle[]>;
  equityBtc: number;
  cashBtc: number;
  positions: Record<string, number>;
}) => Order[];

function simulate(candles: Record<string, Candle[]>, decide: DecideFn, warmup: number): SimResult {
  const total = Math.min(...ASSETS.map((a) => candles[a].length));
  let cash = 1;
  const units: Record<string, number> = { ETH: 0, SOL: 0, RAY: 0 };
  let pending: Order[] = [];
  let trades = 0;
  let feesPaid = 0;
  const equityCurve: number[] = [];
  let peak = 1;
  let maxDD = 0;
  let peakIB = 1;
  let maxDDIB = 0;

  const equityAt = (i: number, useLow: boolean) => {
    let eq = cash;
    for (const a of ASSETS) eq += units[a] * (useLow ? candles[a][i].l : candles[a][i].c);
    return eq;
  };

  for (let i = 0; i < total; i++) {
    // Fill pending orders at this candle's open.
    for (const ord of pending) {
      const px = candles[ord.asset][i].o;
      if (ord.side === "buy") {
        const spend = Math.min(ord.btcAmount, cash);
        if (spend <= 0) continue;
        const fee = spend * FEE;
        feesPaid += fee;
        units[ord.asset] += (spend - fee) / px;
        cash -= spend;
        trades++;
      } else {
        const heldValue = units[ord.asset] * px;
        const sellValue = Math.min(ord.btcAmount, heldValue);
        if (sellValue <= 0) continue;
        const sellUnits = sellValue / px;
        const fee = sellValue * FEE;
        feesPaid += fee;
        units[ord.asset] -= sellUnits;
        cash += sellValue - fee;
        trades++;
      }
    }
    pending = [];

    const eq = equityAt(i, false);
    equityCurve.push(eq);
    if (eq > peak) peak = eq;
    maxDD = Math.max(maxDD, 1 - eq / peak);
    const eqLow = equityAt(i, true);
    if (eq > peakIB) peakIB = eq;
    maxDDIB = Math.max(maxDDIB, 1 - eqLow / peakIB);

    if (i < warmup || i >= total - 1) continue;
    const slice: Record<string, Candle[]> = {};
    for (const a of ASSETS) slice[a] = candles[a].slice(0, i + 1);
    const positions: Record<string, number> = {};
    for (const a of ASSETS) positions[a] = units[a] * candles[a][i].c;
    pending = decide({ index: i, totalCandles: total, candles: slice, equityBtc: eq, cashBtc: cash, positions });
  }

  // Final liquidation at last close.
  const last = total - 1;
  for (const a of ASSETS) {
    if (units[a] > 0) {
      const v = units[a] * candles[a][last].c;
      cash += v * (1 - FEE);
      feesPaid += v * FEE;
      units[a] = 0;
    }
  }
  const finalBtc = cash;
  if (finalBtc > peak) peak = finalBtc;
  maxDD = Math.max(maxDD, 1 - finalBtc / peak);
  return { score: finalBtc * (1 - maxDD), finalBtc, maxDrawdown: maxDD, maxDrawdownIntrabar: maxDDIB, trades, feesPaid, equityCurve };
}

// ---------- baselines ----------
function holdBtc(): SimResult {
  return { score: 1, finalBtc: 1, maxDrawdown: 0, maxDrawdownIntrabar: 0, trades: 0, feesPaid: 0, equityCurve: [] };
}

function emaCrossoverDecide(ctx: Parameters<DecideFn>[0]): Order[] {
  const orders: Order[] = [];
  const ema = (vals: number[], p: number) => {
    const k = 2 / (p + 1);
    let e = vals[0];
    for (let i = 1; i < vals.length; i++) e = vals[i] * k + e * (1 - k);
    return e;
  };
  const longs: string[] = [];
  for (const a of ASSETS) {
    const closes = ctx.candles[a].map((c) => c.c);
    if (closes.length < 40) continue;
    if (ema(closes, 8) > ema(closes, 32)) longs.push(a);
  }
  const target = longs.length ? ctx.equityBtc / longs.length : 0;
  for (const a of ASSETS) {
    const pos = ctx.positions[a] || 0;
    const want = longs.includes(a) ? target : 0;
    const diff = want - pos;
    if (diff > ctx.equityBtc * 0.02) orders.push({ asset: a, side: "buy", btcAmount: Math.min(diff, ctx.cashBtc) });
    else if (diff < -ctx.equityBtc * 0.02) orders.push({ asset: a, side: "sell", btcAmount: -diff });
  }
  return orders;
}

// ---------- synthetic regimes ----------
function mulberry32(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gauss(rnd: () => number): number {
  let u = 0, v = 0;
  while (u === 0) u = rnd();
  while (v === 0) v = rnd();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

type Regime = "trendUp" | "trendDown" | "range" | "crash" | "chop" | "vRecovery" | "rotation";
const REGIMES: Regime[] = ["trendUp", "trendDown", "range", "crash", "chop", "vRecovery", "rotation"];

function genRegime(regime: Regime, seed: number, warmup: number, window: number): Record<string, Candle[]> {
  const rnd = mulberry32(seed);
  const total = warmup + window;
  const startPx: Record<string, number> = { ETH: 0.0277, SOL: 0.0016, RAY: 0.000012 };
  const baseVol: Record<string, number> = { ETH: 0.0016, SOL: 0.0024, RAY: 0.0032 };
  const out: Record<string, Candle[]> = {};
  const leader = ASSETS[seed % 3];
  const second = ASSETS[(seed + 1) % 3];
  for (const a of ASSETS) {
    const candles: Candle[] = [];
    let price = startPx[a];
    let anchor = price;
    for (let i = 0; i < total; i++) {
      const inWindow = i >= warmup;
      const wi = i - warmup;
      let drift = 0;
      let vol = baseVol[a];
      if (inWindow) {
        switch (regime) {
          case "trendUp": drift = a === leader ? 0.0016 : a === second ? 0.0007 : -0.0002; break;
          case "trendDown": drift = -0.0012; break;
          case "range": drift = 0.02 * (anchor / price - 1); break;
          case "crash": drift = wi >= 90 && wi < 130 ? -0.004 : wi >= 130 && wi < 170 ? 0.001 : 0.0002; vol = wi >= 90 && wi < 130 ? baseVol[a] * 2.2 : baseVol[a]; break;
          case "chop": drift = 0; vol = baseVol[a] * 2.0; break;
          case "vRecovery": drift = wi < 110 ? -0.0022 : 0.0026; break;
          case "rotation": drift = wi < window / 2 ? (a === leader ? 0.0016 : -0.0003) : (a === second ? 0.0016 : -0.0003); break;
        }
      }
      const shock = gauss(rnd) * vol;
      const o = price;
      const c = price * Math.exp(drift + shock);
      const h = Math.max(o, c) * (1 + Math.abs(gauss(rnd)) * vol * 0.4);
      const l = Math.min(o, c) * (1 - Math.abs(gauss(rnd)) * vol * 0.4);
      const trendBoost = drift > 0.001 ? 1.8 : 1;
      const v = 100 * trendBoost * (0.5 + rnd());
      candles.push({ t: i * 900000, o, h, l, c, v });
      price = c;
    }
    out[a] = candles;
  }
  return out;
}

// ---------- evaluation ----------
const WARMUP = 200;
const WINDOW = 288; // 72h of 15m candles

function evalSynthetic(params: Partial<Params>, seeds: number[]): { scores: number[]; byRegime: Record<string, number[]> } {
  const scores: number[] = [];
  const byRegime: Record<string, number[]> = {};
  for (const regime of REGIMES) {
    byRegime[regime] = [];
    for (const seed of seeds) {
      const data = genRegime(regime, seed * 7919 + regime.length * 131, WARMUP, WINDOW);
      const bot = createBot(params);
      const res = simulate(data, (ctx) => bot.onCandle(ctx), WARMUP);
      scores.push(res.score);
      byRegime[regime].push(res.score);
    }
  }
  return { scores, byRegime };
}

function pct(sorted: number[], q: number): number {
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor(q * sorted.length)));
  return sorted[idx];
}

function summarize(scores: number[]) {
  const s = [...scores].sort((a, b) => a - b);
  const mean = scores.reduce((x, y) => x + y, 0) / scores.length;
  return { mean, p5: pct(s, 0.05), p25: pct(s, 0.25), median: pct(s, 0.5), min: s[0], max: s[s.length - 1], fracAbove1: scores.filter((x) => x > 1).length / scores.length };
}

function evalReal(params: Partial<Params>): { scores: number[]; details: string[] } | null {
  const path = new URL("./data/real-klines.json", import.meta.url).pathname;
  if (!existsSync(path)) return null;
  const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, Candle[]>;
  const total = Math.min(...ASSETS.map((a) => raw[a].length));
  const scores: number[] = [];
  const details: string[] = [];
  for (let start = WARMUP; start + WINDOW <= total; start += WINDOW) {
    const slice: Record<string, Candle[]> = {};
    for (const a of ASSETS) slice[a] = raw[a].slice(start - WARMUP, start + WINDOW);
    const bot = createBot(params);
    const res = simulate(slice, (ctx) => bot.onCandle(ctx), WARMUP);
    const emaRes = simulate(slice, emaCrossoverDecide, WARMUP);
    scores.push(res.score);
    const d = new Date(raw.ETH[start].t).toISOString().slice(0, 10);
    details.push(`${d}: bot=${res.score.toFixed(4)} (final ${res.finalBtc.toFixed(4)}, DD ${(res.maxDrawdown * 100).toFixed(2)}%, trades ${res.trades}) emaCross=${emaRes.score.toFixed(4)} hold=1.0000`);
  }
  return { scores, details };
}

function main() {
  const mode = process.argv[2] || "eval";
  const seeds = Array.from({ length: 20 }, (_, i) => i + 1);

  if (mode === "sweep") {
    const grid: Partial<Params>[] = [];
    for (const maxExposure of [0.4, 0.6, 0.8])
      for (const brakeDrawdown of [0.02, 0.03, 0.04])
        for (const trailMult of [1.2, 1.5, 2.0])
          for (const hurdle of [0.003, 0.004, 0.006])
            grid.push({ maxExposure, brakeDrawdown, trailMult, hurdle });
    const results = grid.map((g) => {
      const { scores } = evalSynthetic(g, seeds);
      const s = summarize(scores);
      return { g, ...s };
    });
    results.sort((a, b) => b.p5 - a.p5 || b.mean - a.mean);
    console.log("Top 10 by worst-case (p5), then mean:");
    for (const r of results.slice(0, 10)) {
      console.log(JSON.stringify(r.g), `mean=${r.mean.toFixed(4)} p5=${r.p5.toFixed(4)} med=${r.median.toFixed(4)} min=${r.min.toFixed(4)} >1:${(r.fracAbove1 * 100).toFixed(0)}%`);
    }
    console.log("\nBottom 3:");
    for (const r of results.slice(-3)) {
      console.log(JSON.stringify(r.g), `mean=${r.mean.toFixed(4)} p5=${r.p5.toFixed(4)} med=${r.median.toFixed(4)} min=${r.min.toFixed(4)} >1:${(r.fracAbove1 * 100).toFixed(0)}%`);
    }
    return;
  }

  // eval mode: default params vs baselines
  const { scores, byRegime } = evalSynthetic({}, seeds);
  const s = summarize(scores);
  console.log("=== Synthetic regimes (7 regimes x 20 seeds = 140 windows of 72h) ===");
  console.log(`Bot (default params): mean=${s.mean.toFixed(4)} p5=${s.p5.toFixed(4)} p25=${s.p25.toFixed(4)} median=${s.median.toFixed(4)} min=${s.min.toFixed(4)} max=${s.max.toFixed(4)} frac>1=${(s.fracAbove1 * 100).toFixed(1)}%`);
  for (const r of REGIMES) {
    const rs = summarize(byRegime[r]);
    console.log(`  ${r.padEnd(10)} mean=${rs.mean.toFixed(4)} median=${rs.median.toFixed(4)} min=${rs.min.toFixed(4)}`);
  }
  // EMA crossover baseline on same data
  const emaScores: number[] = [];
  for (const regime of REGIMES) for (const seed of seeds) {
    const data = genRegime(regime, seed * 7919 + regime.length * 131, WARMUP, WINDOW);
    emaScores.push(simulate(data, emaCrossoverDecide, WARMUP).score);
  }
  const es = summarize(emaScores);
  console.log(`EMA crossover baseline: mean=${es.mean.toFixed(4)} p5=${es.p5.toFixed(4)} median=${es.median.toFixed(4)} min=${es.min.toFixed(4)} frac>1=${(es.fracAbove1 * 100).toFixed(1)}%`);
  console.log(`Hold BTC baseline: 1.0000 everywhere`);

  const real = evalReal({});
  if (real) {
    console.log("\n=== Real Binance 15m klines (ETHBTC/SOLBTC/RAYBTC), non-overlapping 72h windows ===");
    for (const d of real.details) console.log("  " + d);
    const rs = summarize(real.scores);
    console.log(`Bot on real windows: mean=${rs.mean.toFixed(4)} median=${rs.median.toFixed(4)} min=${rs.min.toFixed(4)} max=${rs.max.toFixed(4)} frac>1=${(rs.fracAbove1 * 100).toFixed(1)}%`);
  } else {
    console.log("\nNo real-klines.json found; run fetch-data.ts first.");
  }
}

main();
