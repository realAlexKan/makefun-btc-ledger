// Backtest harness for BTC Ledger v2 (btc-ledger/v1 scoring).
// Drives the stream bot (main.ts createStreamBot) through an exact-integer
// replication of the harness market: 1 BTC start (1e12 pBTC), buys/sells as
// whole percents of total holdings filling at the next step's open with a
// 0.3% fee, final liquidation at latest closes, score = floor(F * (1 - D)).
// Windows are 288 steps with no warmup, exactly as graded.
//
//   node backtest.ts eval              synthetic + real (data/real-klines.json)
//   node backtest.ts practice <kitdir> kit practice window
//   node backtest.ts sweep             small parameter sweep on synthetic
import { createStreamBot } from "./main.ts";
import type { Decision, Params } from "./main.ts";
import { readFileSync, existsSync } from "node:fs";
import { gunzipSync } from "node:zlib";

const ASSETS = ["ETH", "SOL", "RAY"];
const STEP_MS = 900000;
const SCALE = 1000000000000n;

interface StepCandle { o: bigint; h: bigint; l: bigint; c: bigint }
interface WindowData { name: string; startT: number; steps: Record<string, StepCandle>[] }
interface FCandle { t: number; o: number; h: number; l: number; c: number; v: number }

function value(q: bigint, p: bigint): bigint { return (q * p) / SCALE; }

function runWindow(win: WindowData, makeBot: () => (line: string) => Decision) {
  const decide = makeBot();
  let cash = SCALE;
  const qty: Record<string, bigint> = { ETH: 0n, SOL: 0n, RAY: 0n };
  const latestClose: Record<string, bigint> = { ETH: 0n, SOL: 0n, RAY: 0n };
  interface Pending { side: "buy" | "sell"; spend: bigint; qtySell: bigint; asset: string; decidedStep: number }
  let pending: Pending[] = [];
  let trades = 0;
  const equityCurve: bigint[] = [SCALE];
  const totalHoldings = (): bigint => {
    let e = cash;
    for (const a of ASSETS) if (qty[a] > 0n && latestClose[a] > 0n) e += value(qty[a], latestClose[a]);
    return e;
  };
  const nSteps = win.steps.length;
  for (let s = 0; s < nSteps; s++) {
    const step = win.steps[s];
    for (const pd of pending) {
      const candle = step[pd.asset];
      if (!candle || pd.decidedStep !== s - 1) continue;
      if (pd.side === "buy") {
        const q = (((pd.spend * 9970n) / 10000n) * SCALE) / candle.o;
        if (q > 0n) { qty[pd.asset] += q; cash -= pd.spend; trades++; }
      } else {
        const sold = pd.qtySell < qty[pd.asset] ? pd.qtySell : qty[pd.asset];
        if (sold > 0n) { cash += (value(sold, candle.o) * 9970n) / 10000n; qty[pd.asset] -= sold; trades++; }
      }
    }
    pending = [];
    for (const a of ASSETS) {
      const candle = step[a];
      if (!candle) continue;
      latestClose[a] = candle.c;
      const line = JSON.stringify({ asset: a, t: win.startT + s * STEP_MS, open: candle.o.toString(), high: candle.h.toString(), low: candle.l.toString(), close: candle.c.toString(), volume: "0" });
      const d = decide(line);
      if (s === nSteps - 1) continue;
      const E = totalHoldings();
      if (d.action === "buy" && Number.isInteger(d.pct) && d.pct >= 20 && d.pct <= 100) {
        const spend = (E * BigInt(d.pct)) / 100n;
        let pendSpend = 0n;
        for (const pd of pending) if (pd.side === "buy") pendSpend += pd.spend;
        if (spend <= cash - pendSpend && spend > 0n) pending.push({ side: "buy", spend, qtySell: 0n, asset: a, decidedStep: s });
      } else if (d.action === "sell" && Number.isInteger(d.pct) && d.pct >= 20 && d.pct <= 100) {
        let qSell = (((E * BigInt(d.pct)) / 100n) * SCALE) / candle.c;
        if (qSell >= qty[a]) qSell = qty[a];
        if (qSell > 0n && qty[a] > 0n) pending.push({ side: "sell", spend: 0n, qtySell: qSell, asset: a, decidedStep: s });
      }
    }
    equityCurve.push(totalHoldings());
  }
  let F = cash;
  for (const a of ASSETS) if (qty[a] > 0n) F += (value(qty[a], latestClose[a]) * 9970n) / 10000n;
  equityCurve.push(F);
  let peak = equityCurve[0];
  let worstNum = 1n, worstDen = 1n, first = true;
  for (const e of equityCurve) {
    if (e > peak) peak = e;
    if (first || e * worstDen < worstNum * peak) { worstNum = e; worstDen = peak; first = false; }
  }
  const scoreP = (F * worstNum) / worstDen;
  const eq = equityCurve.map((x) => Number(x) / 1e12);
  let pk = 1, dd = 0;
  for (const e of eq) { if (e > pk) pk = e; dd = Math.max(dd, 1 - e / pk); }
  return { score: Number(scoreP) / 1e12, finalBtc: Number(F) / 1e12, maxDD: dd, trades };
}

function floatsToWindow(name: string, candles: Record<string, FCandle[]>, startIdx: number, len: number): WindowData {
  const steps: Record<string, StepCandle>[] = [];
  for (let i = 0; i < len; i++) {
    const step: Record<string, StepCandle> = {};
    for (const a of ASSETS) {
      const c = candles[a][startIdx + i];
      const conv = (x: number) => BigInt(Math.max(1, Math.round(x * 1e12)));
      step[a] = { o: conv(c.o), h: conv(c.h), l: conv(c.l), c: conv(c.c) };
    }
    steps.push(step);
  }
  return { name, startT: candles.ETH[startIdx].t, steps };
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
const REGIMES = ["trendUp", "trendDown", "range", "crash", "chop", "vRecovery", "rotation", "flat", "spikeFade"];

function genSynthetic(regime: string, seed: number, window = 288, pre = 0): WindowData {
  const rnd = mulberry32(seed);
  const total = window + pre;
  const startPx: Record<string, number> = { ETH: 0.0277, SOL: 0.0016, RAY: 0.000012 };
  const baseVol: Record<string, number> = { ETH: 0.0016, SOL: 0.0024, RAY: 0.0032 };
  const leader = ASSETS[seed % 3];
  const second = ASSETS[(seed + 1) % 3];
  const candles: Record<string, FCandle[]> = {};
  const mkt: number[] = [];
  for (let i = 0; i < total; i++) mkt.push(gauss(rnd));
  for (const a of ASSETS) {
    const arr: FCandle[] = [];
    let price = startPx[a];
    const anchor = price;
    for (let ii = 0; ii < total; ii++) {
      const i = ii - pre;
      let drift = 0, vol = baseVol[a];
      switch (regime) {
        case "trendUp": drift = a === leader ? 0.0016 : a === second ? 0.0007 : -0.0002; break;
        case "trendDown": drift = -0.0012; break;
        case "range": drift = 0.02 * (anchor / price - 1); break;
        case "crash": drift = i >= 90 && i < 130 ? -0.004 : i >= 130 && i < 170 ? 0.001 : 0.0002; vol = i >= 90 && i < 130 ? baseVol[a] * 2.2 : baseVol[a]; break;
        case "chop": drift = 0; vol = baseVol[a] * 2.0; break;
        case "vRecovery": drift = i < 110 ? -0.0022 : 0.0026; break;
        case "rotation": drift = i < window / 2 ? (a === leader ? 0.0016 : -0.0003) : (a === second ? 0.0016 : -0.0003); break;
        case "flat": drift = 0; vol = baseVol[a] * 0.6; break;
        case "spikeFade": drift = a === leader ? (i >= 60 && i < 84 ? 0.006 : i >= 84 && i < 140 ? -0.0035 : 0) : -0.0002; break;
      }
      const shock = (0.55 * mkt[ii] + 0.835 * gauss(rnd)) * vol;
      const o = price;
      const c = price * Math.exp(drift + shock);
      const h = Math.max(o, c) * (1 + Math.abs(gauss(rnd)) * vol * 0.4);
      const l = Math.min(o, c) * (1 - Math.abs(gauss(rnd)) * vol * 0.4);
      arr.push({ t: 1796084100000 + ii * STEP_MS, o, h, l, c, v: 0 });
      price = c;
    }
    candles[a] = arr;
  }
  return floatsToWindow(`syn-${regime}-${seed}-pre${pre}`, candles, pre, window);
}

function summarize(scores: number[]) {
  const s = [...scores].sort((a, b) => a - b);
  const q = (f: number) => s[Math.min(s.length - 1, Math.max(0, Math.floor(f * s.length)))];
  const frac = (t: number) => scores.filter((x) => x > t).length / scores.length;
  return {
    n: scores.length,
    mean: scores.reduce((x, y) => x + y, 0) / scores.length,
    median: q(0.5), p5: q(0.05), p95: q(0.95), min: s[0], max: s[s.length - 1],
    gt105: frac(1.05), gt110: frac(1.10), gt120: frac(1.20),
  };
}
function fmt(m: ReturnType<typeof summarize>): string {
  return `n=${m.n} mean=${m.mean.toFixed(4)} med=${m.median.toFixed(4)} p5=${m.p5.toFixed(4)} p95=${m.p95.toFixed(4)} min=${m.min.toFixed(4)} max=${m.max.toFixed(4)} >1.05:${(m.gt105 * 100).toFixed(1)}% >1.10:${(m.gt110 * 100).toFixed(1)}% >1.20:${(m.gt120 * 100).toFixed(1)}%`;
}
function evalOn(windows: WindowData[], params?: Partial<Params>): number[] {
  return windows.map((w) => runWindow(w, () => createStreamBot(params).decide).score);
}

function loadPractice(kitDir: string): WindowData {
  interface UsdCandle { t: number; o: string; h: string; l: string; c: string }
  const loadUsd = (series: string): UsdCandle[] => gunzipSync(readFileSync(`${kitDir}/dataset/candles/${series}.ndjson.gz`)).toString("utf8").trim().split("\n").map((x) => JSON.parse(x));
  const btc = loadUsd("BTC");
  const byT: Record<string, Map<number, UsdCandle>> = {};
  for (const a of ASSETS) byT[a] = new Map(loadUsd(a).map((c) => [c.t, c]));
  const steps: Record<string, StepCandle>[] = [];
  for (const b of btc) {
    const bo = BigInt(b.o), bh = BigInt(b.h), bl = BigInt(b.l), bc = BigInt(b.c);
    const step: Record<string, StepCandle> = {};
    for (const a of ASSETS) {
      const c = byT[a].get(b.t);
      if (!c) continue;
      const o = (BigInt(c.o) * SCALE) / bo;
      const cl = (BigInt(c.c) * SCALE) / bc;
      let h = (BigInt(c.h) * SCALE) / bl;
      let l = (BigInt(c.l) * SCALE) / bh;
      if (h < o) h = o; if (h < cl) h = cl;
      if (l > o) l = o; if (l > cl) l = cl;
      step[a] = { o, h, l, c: cl };
    }
    steps.push(step);
  }
  return { name: "practice", startT: btc[0].t, steps };
}

function main() {
  const mode = process.argv[2] || "eval";
  if (mode === "practice") {
    const kitDir = process.argv[3];
    if (!kitDir) { console.log("usage: node backtest.ts practice <kitdir>"); return; }
    const win = loadPractice(kitDir);
    const r = runWindow(win, () => createStreamBot().decide);
    console.log(`practice: score=${r.score.toFixed(6)} final=${r.finalBtc.toFixed(6)} maxDD=${(r.maxDD * 100).toFixed(3)}% trades=${r.trades}`);
    return;
  }
  const synTest: WindowData[] = [];
  for (const r of REGIMES) for (let s = 101; s <= 140; s++) synTest.push(genSynthetic(r, s * 7919 + r.length * 131, 288, 0));
  const synPre: WindowData[] = [];
  for (const r of REGIMES) for (let s = 201; s <= 230; s++) synPre.push(genSynthetic(r, s * 7919 + r.length * 131, 288, 120));

  if (mode === "sweep") {
    const grid: Partial<Params>[] = [];
    for (const probeBase of [50, 65, 80])
      for (const probeStop of [0.02, 0.03])
        for (const retMidThr of [0.008, 0.012])
          for (const requireBreakout of [true, false])
            grid.push({ probeBase, probeStop, retMidThr, requireBreakout });
    const results = grid.map((g) => {
      const m = summarize(evalOn(synTest, g));
      return { g, ...m, tail: m.gt105 + 2 * m.gt110 + 3 * m.gt120 };
    });
    results.sort((a, b) => b.tail - a.tail);
    for (const r of results.slice(0, 10)) console.log(JSON.stringify(r.g), `tail=${r.tail.toFixed(3)} mean=${r.mean.toFixed(4)} p5=${r.p5.toFixed(4)} >1.2:${(r.gt120 * 100).toFixed(1)}%`);
    return;
  }

  console.log("=== Synthetic test (9 regimes x 40 seeds = 360 windows, no warmup) ===");
  console.log("bot: " + fmt(summarize(evalOn(synTest))));
  console.log("=== Synthetic pre-trend test (9 x 30 = 270, 120 pre-steps discarded) ===");
  console.log("bot: " + fmt(summarize(evalOn(synPre))));
  const realPath = new URL("./data/real-klines.json", import.meta.url).pathname;
  if (existsSync(realPath)) {
    const real = JSON.parse(readFileSync(realPath, "utf8")) as Record<string, FCandle[]>;
    const total = Math.min(...ASSETS.map((a) => real[a].length));
    const wins: WindowData[] = [];
    for (let start = 0; start + 288 <= total; start += 48) wins.push(floatsToWindow(`real@${start}`, real, start, 288));
    console.log(`=== Real Binance windows (288 steps, stride 48, n=${wins.length}) ===`);
    console.log("bot: " + fmt(summarize(evalOn(wins))));
  } else {
    console.log("\nNo data/real-klines.json found; run fetch-data.ts first.");
  }
}

main();
