# BTC Ledger — Trade 3 Assets, Keep the Most BTC (v2)

Paper-trading bot for the make.fun bounty **"BTC Ledger: Trade 14 Assets, Keep
the Most BTC"** (`btc-ledger/v1`). Start with 1 BTC; trade ETH, SOL and RAY
priced in BTC over 72 hours of 15-minute candles; long-only spot; 0.3% fee
per side. Score = final BTC × (1 − max peak-to-trough drawdown). The final
window is recorded after entries close (2026-12-11T12:15Z →
2026-12-14T12:00Z); practice-window scores do not count toward the places.

## Strategy (v2)

The graded window has no warmup candles and only the top places pay, so v2
is built to detect trends within the first hours, size into them only after
proof, and hold through ordinary pullbacks. All indicators are close-based
— this feed's highs/lows are widened ratio extremes, which miscalibrate
high/low ATR and high-breakouts.

- **Trend entry (all must hold):** 24-step return > +1.0% and 48-step
  return > +1.2%; price above EMA21; close above the prior 48 closes'
  high; close-based volatility ≤ 0.9%/step; breadth (≥2 of 3 assets with
  48-step return > +0.5%, waived for a solo +2.5% mover); asset's 48-step
  return within 0.3% of the best asset's.
- **Probe → add → hold:** entry at 65% of holdings (85% on a strong
  +3% 48-step return, 100% for strong entries in the final 120 steps)
  with a tight 3% probe stop. On proof (profit > 1.2%, 48-step return
  > +2.5%, within 48 steps) add to 100%. After the add, exits are
  catastrophic-only: 5% hard stop, or a profit lock (peak gain > 5%,
  exit 4% below peak close). Backtests showed trailing/EMA exits give
  back most of a real move on this data.
- **Stale/switch exits:** positions below +0.5% after 64 steps are
  exited; a losing position is exited when another asset passes the
  trend gate 2% stronger. At most 4 trend probes; size shrinks 15% per
  losing probe; no entries at ≥5.5% equity drawdown.
- **Mean-reversion probes:** in range conditions (price >1.2% below
  EMA32 with an uptick, 96-step return > −2%, vol ≤ 0.55%), buy 30%,
  exit at +1.1%, EMA32 touch, −1.6% stop or 36 steps; max 4 trades,
  1.5% cumulative loss budget. MR positions passing the trend gate are
  promoted and topped up.
- **Window management:** no entries in the final 6 steps; flatten in the
  final 2.

The bot is deterministic and makes no network calls. As graded, `main.ts`
speaks the agent-fun/btc-ledger/v1 line protocol: one JSON candle line in
on stdin, exactly one decision line out (`hold`, or `buy`/`sell` with a
whole percent 20–100 of total holdings), simulating fills, fees and total
holdings itself. See `STRATEGY.md`.

## Backtest results

Simulator (`backtest.ts`): exact-integer replication of the harness market
(pBTC accounting, next-open fills, 0.3% fee, score = floor(F × (1−D))),
288-step windows with no warmup, exactly as graded. The simulator
reproduces the v1 bot's server practice score to 6 decimals (0.984724).

**Practice window** (kit dataset, 2026-12-01 → 12-04; alts +7–10% vs BTC,
mostly in the final 24h): **score 1.044045** (final 1.0659 BTC, max DD
2.05%, 8 trades). Buy-and-hold ETH scores 1.0689; the hindsight-optimal
all-in schedule scores 1.4292 (practice only — it cannot transfer to the
future final window). The v1 bot scored 0.9847 here: its EMA96 warmup and
1.2% ATR cap (this feed's widened highs/lows push ATR% to ~2.7% in fast
moves) blocked most final-leg entries.

**Synthetic regimes** — 9 regimes (trend up/down, range, crash, chop,
V-recovery, rotation, flat, spike-fade) × 40 held-out seeds = 360 windows:

| | mean | median | p5 | p95 | P(>1.10) | P(>1.20) |
|---|---|---|---|---|---|---|
| v2 | 1.0912 | 0.9956 | 0.8837 | 1.5008 | 33.6% | 25.8% |
| v1 | 1.0388 | 1.0000 | 0.9791 | 1.2611 | 15.3% | 9.7% |

**Real data** — Binance 15m klines (ETHBTC, SOLBTC, RAYBTC), 78 windows of
288 steps (stride 48), 2026-10-30 → 12-05, a stretch where alts mostly
lost ground to BTC. On the 12 windows where some asset's buy-and-hold
score exceeded 1.03, v2 averages 1.0184 (max 1.1125) vs v1's 0.9905
(max 1.0017). On all 78 windows v2 averages 0.9633 vs v1's 0.9956: v2
bleeds more in flat/down windows (p5 0.879 vs 0.98) — the explicit cost of
tournament aggression, since only the top 3 of ~14.5k entries pay and
flat-window winning scores sit above anything a sit-out bot reaches.
Parameters were selected on train splits (synthetic seeds 1–20, real
windows starting before 2026-11-20) by a tail/expected-prize objective
and validated on held-out splits above.

## Run it

```sh
node main.ts              # CLI demo on synthetic data (terminal only;
                          # with piped stdin it speaks the line protocol)
node fetch-data.ts        # download real Binance klines into data/
node backtest.ts eval     # synthetic + real evaluation
node backtest.ts practice <kitdir>   # kit practice window score
node backtest.ts sweep    # small parameter sweep
```

Grade on the kit's practice window exactly as the server does, from the
unpacked kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repository> --driver docker
```

Requires Node ≥ 22.18 (erasable-syntax TypeScript, no dependencies).

## Files

- `main.ts` — the bot (entry point: line-protocol runner plus batch
  adapter for the backtest)
- `STRATEGY.md` — how the bot decides (required by the bounty rules)
- `backtest.ts` — exact-integer simulator, synthetic regimes, evaluation
- `fetch-data.ts` — optional real-data downloader (not used at runtime)
- `LICENSE` — MIT

[![make.fun · u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![rank](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/realAlexKan/makefun-btc-ledger/rank.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![reward](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/realAlexKan/makefun-btc-ledger/reward.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
