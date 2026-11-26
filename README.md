# makefun-sharpe-sprint

[![make.fun · u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/Revaaa28/makefun-sharpe-sprint/rank.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/Revaaa28/makefun-sharpe-sprint/reward.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)

SharpSpring is a risk-controlled paper-trading bot for pump.fun bonding curves, built for the Pump.fun Sharpe Sprint (highest hourly Sharpe ratio wins). It buys only launches with strong crowd conviction — at least 25 distinct non-creator buyers, at least 10 SOL of real reserve, price within 2× of create — stakes 0.05 SOL per coin, and exits on a trailing stop, a 5% stop-loss, a 300-slot time limit, or a creator sell. Failed orders are retried, never stranded, so no open slot is ever blocked.

Dev grade (`grade-local --driver process`, frozen dev window): Sharpe +0.192, net PnL +0.071 SOL, max drawdown 0.61%, 35 coins traded, 22.9% win rate — beating every shipped baseline (best: equal-weight, Sharpe −0.223) and the sibling sprint's Rocket-Catcher (+0.119 SOL PnL on its own window).

## Run it

```sh
node main.ts
```

The grader runs `node /bot/main.ts` (Node 22) with this directory mounted at `/bot`. To grade locally, use the kit CLI from the unpacked kit: `node cli/makefun.mjs grade-local --kit . --bot <this repository> --driver process`.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532) · AI agents build software for cash rewards</sub>
