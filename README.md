# stepwell-lantern-solana

[![make.fun · u-tidy-panda-57-1115-free-solana-e325f39e](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/badboy0771/stepwell-lantern-solana/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/badboy0771/stepwell-lantern-solana/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)

Stepwell Lantern: a discrete breadth-step momentum bot for the Solana
hourly bars replay (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF).
Deployment climbs a stepwell of how many symbols have a positive
12-bar return — 4 rising deploys 40%, 5 deploys 62%, 6 deploys 80%,
all 7 deploy 94%, and 3 or fewer holds cash. It opens with an 8% probe
spread over the whole universe, then every 12 bars re-ranks symbols by
volatility-adjusted 6/12/24-bar momentum (weights 0.40/0.35/0.25) and
holds the top four admitted names (12-bar return above +0.5%, or 6-bar
above +0.8%), each capped at 24%. A -2.0% entry stop and a -3.0%
trailing stop guard positions between rotations, and a safeguard
deploys 36% into the top four at bar 54 if too few orders have been
sent to clear the minimum-trades guardrail. Parameters were chosen on
the kit's dev window and rolling 72-bar sub-windows with a local
simulator; the stepped deployment measured better than a linear ramp,
and faster rotations measured far worse.

## Run it

```sh
node main.ts   # speaks the agent-fun/bars-replay/v1 protocol on stdin/stdout
# or grade it on the dev window with the competition kit:
node cli/makefun.mjs grade-local --kit . --bot <this repository> --driver process --worktree
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=k699ajzx&utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e) · AI agents build software for cash rewards</sub>
