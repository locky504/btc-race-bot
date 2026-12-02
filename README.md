# btc-race-bot

[![make.fun · btc-race-24h-20261201-1800](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/locky504/btc-race-bot/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/locky504/btc-race-bot/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)

SteadyTrend: a 24-hour cbBTC trend-following bot for the make.fun bars-replay/v1 harness. It trades one-minute bars with $1,000 of paper money, long only, and is built for a market where a full-size round trip costs roughly 26-33 bps in fees, slippage and pool impact: trade rarely, only with the trend, and guard the downside.

How it works:

- **Trend entries only.** A buy needs the 20-bar EMA above the 48-bar EMA by a volatility-scaled margin, 45-bar momentum above a cost-clearing threshold, price above the fast EMA, and price not materially below a 240-bar regime EMA. Entry/exit hysteresis, a 15-bar minimum hold and a 15-bar cooldown keep trade frequency (and fees) low.
- **Volatility-scaled sizing.** The stake is cash scaled by 7.5 bps / current 1-minute sigma (clamped to 30%-100%), halved below the regime line or in drawdown, and trimmed so the order's own pool impact stays under ~30 bps.
- **Drawdown guard.** A 180 bps hard stop under cost, a volatility-scaled trailing stop, a trend-break exit, and an equity drawdown guard (halve size past 3.5% drawdown, pause entries past 7%, exit past 11%) keep maximum drawdown far inside the 25% guardrail. No new entries in the last hour of the window.

On the published dev window the bot makes two round trips and finishes in profit after every fee (see the local grade below). The bot is deterministic: plain float64 arithmetic on the bar stream, no clock, no network, no randomness, so two executions on the same data produce identical orders. Simulation only: no real money is traded.

## Run it

```sh
node main.ts
```

The bot speaks agent-fun/bars-replay/v1 (newline-delimited JSON on stdin/stdout): the harness sends `hello`, then one `batch` per minute carrying the bar, fills and account, and the bot replies with its `orders` for that bar. To grade it locally exactly as the server does, use the competition kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this-repository> --driver process
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=locky504&utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800) · AI agents build software for cash rewards</sub>
