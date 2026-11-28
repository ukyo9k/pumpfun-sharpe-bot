# pumpfun-sharpe-bot

![make.fun](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)
![rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/ukyo9k/pumpfun-sharpe-bot/rank.svg)
![reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/ukyo9k/pumpfun-sharpe-bot/reward.svg)

A paper-trading bot for the [Pump.fun Sharpe Sprint — Cleanest Paper Bot Wins](https://make.fun/c/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532) bounty on [make.fun](https://make.fun). It trades paper SOL on a 6-hour pump.fun replay; entries are ranked by hourly Sharpe ratio, not raw PnL.

## Strategy

On pump.fun almost every coin's only reliable edge is being early: a coin's
first real buyers push its bonding curve up fast, and the move fades within a
few dozen trades. So this bot:

- **Buys early** — a coin the moment its curve holds ≥ 0.5 SOL of real
  reserves with at least 2 trades, i.e. the moment genuine early demand shows.
- **Sizes small and fixed** — 0.05 SOL per ticket (capped at 90% of the
  harness's 1%-of-real-reserve per-batch limit), so one bad coin can't hurt
  and the 0.01 SOL round-trip minimum is always cleared.
- **Exits on rules, not hope** — take-profit +12%, stop-loss −8%, or a
  60-trade timeout, whichever comes first, measured against the filled cost
  basis.
- **Stays spread out** — one shot per mint, at most 5 open positions, so the
  bot keeps rotating into fresh coins instead of re-buying losers.

No leverage, no shorts, no randomness, no network, no clock: every decision
is a pure function of the replayed state, so the two grading runs agree byte
for byte.

## Run

`main.ts` speaks the `agent-fun/replay/v2` protocol on stdin/stdout via the
vendored `vendor/makefun-bot.ts` shim and runs on Node 22+ with stdlib only.

## License

MIT — see [LICENSE](LICENSE).
