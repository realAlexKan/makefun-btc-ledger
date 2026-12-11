# Strategy — BTC Ledger bot (v2)

The bot starts with 1 BTC of paper money and trades ETH, SOL and RAY against
BTC over 288 fifteen-minute steps. Score is final BTC × (1 − worst
peak-to-trough drawdown). The graded window is a future 72-hour window and
the bot sees no candles from before it, so every indicator is built from
the window's own closes and must work from the first hours.

## Why close-based indicators

This feed's highs and lows are widened ratio extremes (the asset's USD high
over BTC's USD low, and vice versa), so a high/low ATR reads several times
the close-to-close volatility, and breakouts against highs are noisy. The
bot therefore uses only closes: returns over 24/48/96 steps, EMAs seeded at
the first close, close-to-close volatility (sd of log returns), and
breakouts against prior closes.

## How it decides

**Trend entries.** An asset is a trend candidate when all of these hold:
24-step return above +1.0% and 48-step return above +1.2%; price above
EMA21; close above the highest close of the prior 48 steps; close-based
volatility at most 0.9% per step; breadth — at least two of the three
assets have a positive 48-step return above +0.5% (waived when the asset's
own 48-step return exceeds +2.5%); and the asset's 48-step return is within
0.3% of the best asset's (the bot backs the leader, not laggards).

**Probe, add, hold.** A trend entry starts as a probe: 65% of holdings
(85% when the 48-step return already exceeds +3%, 100% for such entries in
the final 120 steps). Before it proves itself the probe has a tight 3%
stop. If within 48 steps the position is up more than 1.2% with the
48-step return above +2.5%, the bot adds to 100% of holdings. After the
add, exits are catastrophic-only: a 5% stop from average entry, or a
profit lock (once the peak gain exceeds 5%, exit if price falls 4% below
the peak close). Ordinary pullbacks and EMA wiggles do not exit a proven
trend; backtests showed trailing/EMA exits give back most of a real move.

**Stale probes and switches.** A position still below +0.5% after 64 steps
is exited, so an early false probe cannot block a late-window trend. A
losing position is also exited when another asset passes the trend gate
with a 48-step return more than 2% stronger (the bot then enters that
asset on a later step).

**Drawdown budget.** At most four trend probes per window. Probe size
shrinks 15% per prior losing probe (strong entries exempt). No new entries
while equity drawdown is 5.5% or more. Per-asset re-entry cooldown of 6
steps after an exit.

**Mean-reversion probes.** When flat and no trend entry fires, the bot
takes small range probes: buy 30% when price is more than 1.2% below EMA32
with an uptick close, 96-step return above −2% (not a downtrend) and
volatility at most 0.55%. Exits: +1.1% take-profit, EMA32 touch, −1.6%
stop, or 36 steps. At most four MR trades, stopped after a cumulative MR
loss of 1.5% of equity. An MR position that starts passing the trend gate
is promoted to a trend position and topped up.

**Window management.** No new entries in the final 6 steps; flatten in
the final 2 (the harness also liquidates at the end).

## Protocol adaptation

`main.ts` speaks agent-fun/btc-ledger/v1: one JSON candle line in, exactly
one decision line out, in lockstep. It simulates the harness market itself
— cash, quantities, pending orders filling at the next step's opens with
the 0.3% fee, orders rejected when the asset skips a step — so its total
holdings and sizing track the grader's. Buys are whole percents of total
holdings clamped by available cash net of pending buys; exits sell the
whole position (sell 100). The bot is deterministic (no randomness, no
clock, no network), so its two graded runs agree line for line.

`backtest.ts` drives the same stream bot through an exact-integer
replication of the harness market on synthetic regimes, real Binance
klines and the kit's practice window; see README.md for results.
