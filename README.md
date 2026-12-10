# BTC Ledger — Trade 3 Assets, Keep the Most BTC

Paper-trading bot for the make.fun bounty **"BTC Ledger: Trade 3 Assets, Keep
the Most BTC"** (`btc-ledger/v1`). Start with 1 BTC; trade ETH, SOL and RAY
priced in BTC over 72 hours of 15-minute candles; long-only spot; 0.3% fee
per side. Score = final BTC × (1 − max peak-to-trough drawdown).

## Strategy

The score function punishes two things multiplicatively: fees (0.6% per
round trip) and drawdowns. So the default position is BTC itself, and
capital is deployed only when a move is strong enough to plausibly clear
both hurdles:

- **Entry (all must hold):** price above EMA32 and EMA96 with EMA8 > EMA32
  (multi-timeframe alignment); EMA96 still rising over the last 24 candles;
  8-hour momentum > +0.8%; trend strength (EMA8−EMA32)/price ≥ 0.6%; close
  strictly above the prior 24-candle high (breakout); ATR(14) between 0.05%
  and 1.2% of price (skip dead chop and blow-off volatility); volume above
  1.15× its 20-candle average.
- **Sizing:** assets ranked by trend strength; position size scales inversely
  with ATR% toward a 0.4% volatility target; total exposure capped at 70% of
  equity, 40% per asset. No pyramiding.
- **Exits:** ATR trailing stop (1.8× ATR%, clamped to [0.8%, 2.5%]); hard
  stop at −2% from entry; trend break (EMA8 < EMA32 after a 4-candle minimum
  hold); time stop — exit positions still below +0.3% after 48 candles.
- **Drawdown brake:** if portfolio equity falls 2.5% peak-to-trough, flatten
  everything, halt new entries for 48 candles, then re-enter at half size
  until equity makes a new peak.
- **Window management:** per-asset 8-candle re-entry cooldown; no new
  entries in the final 16 candles; flatten in the final 4.

The bot is deterministic and makes no network calls. As graded, `main.ts`
speaks the agent-fun/btc-ledger/v1 line protocol: one JSON candle line in
on stdin, exactly one decision line out (`hold`, or `buy`/`sell` with a
whole percent 20–100 of total holdings), simulating fills, fees and total
holdings itself. The batch interface (`createBot().onCandle(ctx) -> Order[]`)
is retained for `backtest.ts`, which drives the same strategy logic over
full candle sets. See `main.ts` and `STRATEGY.md`.

## Backtest results

Simulator (`backtest.ts`): signals at candle close, fills at next candle
open, 0.3% fee per side on traded notional, equity marked at closes,
drawdown on the close-marked curve, final liquidation at the last close.

**Synthetic regimes** — 7 regimes (trend up/down, range, crash, chop,
V-recovery, rotation) × 20 seeds = 140 independent 72h windows:

| | mean | p5 | median | min | windows > 1 |
|---|---|---|---|---|---|
| This bot | 1.0739 | 0.9772 | 1.0000 | 0.9658 | 45% |
| EMA 8/32 crossover | 1.0803 | 0.7658 | 0.9709 | 0.6449 | 45% |
| Hold BTC | 1.0000 | 1.0000 | 1.0000 | 1.0000 | — |

Per-regime means: trendUp 1.171, vRecovery 1.269, rotation 1.110,
trendDown 1.000, crash 0.990, range 0.992, chop 0.987. The bot matches the
EMA baseline's average while cutting its worst-case drawdown damage by an
order of magnitude (p5 0.977 vs 0.766) — exactly the trade the scoring
function rewards.

**Real data** — Binance public 15m klines (ETHBTC, SOLBTC, RAY derived from
RAYUSDT/BTCUSDT), 13 non-overlapping 72h windows, 2026-10-30 → 2026-12-05,
a stretch where alts mostly lost ground to BTC:

| | mean | median | min |
|---|---|---|---|
| This bot | 0.9948 | 0.9966 | 0.9794 |
| EMA 8/32 crossover | ≈0.83 | — | 0.7573 |
| Hold BTC | 1.0000 | 1.0000 | 1.0000 |

In a hostile alt-vs-BTC tape the bot mostly sits in BTC and bleeds ~0.5% to
fees/false starts, versus ~17% for the naive crossover. Parameters were
chosen from a grid sweep (exposure × brake × trailing multiple × entry
hurdle) optimizing worst-case (5th percentile) score on synthetic regimes,
with a deliberate tilt toward the higher-upside end of the robust plateau
since only the top places pay.

## Run it

```sh
node main.ts              # CLI demo on synthetic data (terminal only;
                          # with piped stdin it speaks the line protocol)
node fetch-data.ts        # download real Binance klines into data/
node backtest.ts eval     # synthetic + real evaluation vs baselines
node backtest.ts sweep    # parameter grid sweep (robustness)
```

Grade on the kit's practice window exactly as the server does, from the
unpacked kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repository> --driver docker
```

Requires Node ≥ 22.18 (erasable-syntax TypeScript, no dependencies).

## Files

- `main.ts` — the bot (entry point: line-protocol runner plus `createBot` /
  `planOrders` batch interface for the backtest)
- `STRATEGY.md` — how the bot decides (required by the bounty rules)
- `backtest.ts` — simulator, synthetic regimes, baselines, sweep
- `fetch-data.ts` — optional real-data downloader (not used at runtime)
- `LICENSE` — MIT

[![make.fun · u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![rank](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/realAlexKan/makefun-btc-ledger/rank.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![reward](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/realAlexKan/makefun-btc-ledger/reward.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
