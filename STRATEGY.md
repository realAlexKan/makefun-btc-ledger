# Strategy — BTC Ledger bot

The bot starts with 1 BTC of paper money and trades ETH, SOL and RAY against
BTC over 288 fifteen-minute steps. Score is final BTC × (1 − worst
peak-to-trough drawdown), so the strategy treats BTC itself as the default
position and deploys capital only into moves strong enough to plausibly
clear both the 0.6% round-trip fee and the multiplicative drawdown penalty.

## How it decides

Each asset is judged on its own candle history (closes in BTC):

- **Entry (all must hold):** price above EMA32 and EMA96 with EMA8 > EMA32
  (multi-timeframe alignment); EMA96 still rising over the last 24 candles;
  8-hour momentum above +0.8%; trend strength (EMA8 − EMA32)/price at least
  0.6%; close strictly above the prior 24-candle high (breakout); ATR(14)
  between 0.05% and 1.2% of price (skip dead chop and blow-off volatility).
  The feed's volume is always 0, so the volume-confirmation check (volume
  above 1.15× its 20-candle average, kept for backtests on real volume data)
  passes.
- **Sizing:** position size scales inversely with ATR% toward a 0.4%
  volatility target, capped at 40% of total holdings per asset and 70%
  deployed in total; expressed as a whole percent of holdings (the
  protocol's 20% minimum trade applies). No pyramiding.
- **Exits:** ATR trailing stop (1.8× ATR%, clamped to [0.8%, 2.5%]); hard
  stop at −2% from the fill price; trend break (EMA8 < EMA32 after a
  4-candle minimum hold); time stop — exit positions still below +0.3%
  after 48 candles. Exits sell the whole position.
- **Drawdown brake:** if step-close equity falls 2.5% peak-to-trough,
  flatten everything, halt new entries for 48 steps, then re-enter at half
  size until equity makes a new peak.
- **Window management:** per-asset 8-step re-entry cooldown; no new entries
  in the final 16 steps; flatten in the final 4.

## Protocol adaptation

`main.ts` speaks agent-fun/btc-ledger/v1: one JSON candle line in, exactly
one decision line out, in lockstep. It simulates the harness market itself —
cash, quantities, pending orders filling at the next step's opens with the
0.3% fee, orders rejected when the asset skips a step — so its total
holdings, exposure caps and brake track the grader's. Same-step entries are
decided in line order (ETH, SOL, RAY); the brake, detected on a step's
closing equity, sells on the following step's lines. The bot is
deterministic (no randomness, no clock, no network), so its two graded runs
agree line for line.

`backtest.ts` drives the same strategy logic through the batch interface
(`createBot`) on synthetic regimes and real Binance klines; see README.md
for results.
