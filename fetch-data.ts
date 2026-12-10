// Optional: download real 15m klines (ETHBTC, SOLBTC, RAYBTC) from Binance's
// public market-data mirror for backtesting. Not used by the bot at runtime.
import { writeFileSync, mkdirSync } from "node:fs";

const SYMBOLS: Record<string, string> = { ETH: "ETHBTC", SOL: "SOLBTC", RAY: "RAYBTC" };
const BASE = "https://data-api.binance.vision/api/v3/klines";

async function fetchSymbol(symbol: string, batches: number) {
  const all: unknown[] = [];
  let endTime: number | undefined;
  for (let b = 0; b < batches; b++) {
    const q = new URLSearchParams({ symbol, interval: "15m", limit: "1000" });
    if (endTime) q.set("endTime", String(endTime));
    const res = await fetch(`${BASE}?${q}`);
    if (!res.ok) throw new Error(`${symbol} HTTP ${res.status}`);
    const rows = (await res.json()) as unknown[][];
    if (!rows.length) break;
    all.unshift(...rows);
    endTime = Number(rows[0][0]) - 1;
  }
  return all.map((r) => {
    const row = r as [number, string, string, string, string, string];
    return { t: row[0], o: +row[1], h: +row[2], l: +row[3], c: +row[4], v: +row[5] };
  });
}

const out: Record<string, { t: number; o: number; h: number; l: number; c: number; v: number }[]> = {};
for (const [asset, symbol] of Object.entries(SYMBOLS)) {
  if (asset === "RAY") continue;
  out[asset] = await fetchSymbol(symbol, 4);
  console.log(asset, out[asset].length, "candles");
}
// RAY/BTC is not a direct Binance pair; derive from RAY/USDT / BTC/USDT.
const rayUsdt = await fetchSymbol("RAYUSDT", 4);
const btcUsdt = await fetchSymbol("BTCUSDT", 4);
const btcByT = new Map(btcUsdt.map((c) => [c.t, c]));
out.RAY = rayUsdt
  .filter((c) => btcByT.has(c.t))
  .map((c) => {
    const b = btcByT.get(c.t)!;
    return { t: c.t, o: c.o / b.o, h: c.h / b.l, l: c.l / b.h, c: c.c / b.c, v: c.v };
  });
console.log("RAY", out.RAY.length, "candles (derived)");
// Align all series to common timestamps.
const common = new Set(out.ETH.map((c) => c.t));
for (const a of ["SOL", "RAY"]) {
  const ts = new Set(out[a].map((c) => c.t));
  for (const t of [...common]) if (!ts.has(t)) common.delete(t);
}
for (const a of Object.keys(out)) out[a] = out[a].filter((c) => common.has(c.t));
console.log("aligned:", out.ETH.length, "candles each");
mkdirSync(new URL("./data", import.meta.url).pathname, { recursive: true });
writeFileSync(new URL("./data/real-klines.json", import.meta.url).pathname, JSON.stringify(out));
console.log("wrote data/real-klines.json");
