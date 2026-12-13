# Pump.fun 6h Paper Replay Bot

[![make.fun · u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/Fawulana/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750-entry/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/Fawulana/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750-entry/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

A deterministic, zero-dependency paper-trading bot for the make.fun
`pumpfun-replay` template (`agent-fun/replay/v2` protocol), in a single
TypeScript file.

## Strategy

Two tiers:

- **Main tier — vertical-momentum breakouts.** A coin whose price has roughly
  doubled (+87% or more) inside the last ~120 slots on net buying flow, with a
  real SOL reserve between 5 and 70, not more than 30% below its all-time peak
  and not already up over 200% across 2500 slots, is bought at the per-batch
  size cap (1% of real reserve), at most 0.55 SOL. Exits: +75% take-profit,
  -24% stop, an 18% trailing stop once up 25%, a liquidity exit if the real
  reserve falls under 65% of its entry level, and a 2500-slot maximum hold.
  One main entry per coin.
- **Filler tier — guardrail insurance.** The minimum bar needs a >=0.01 SOL
  round trip on at least 20 distinct coins, which the selective main tier
  alone may not reach in 6 hours. While the distinct-coin count is behind a
  pace reaching 24 by slot ~45000, the bot cycles one small 0.015 SOL
  position through liquid, mildly-rising, never-traded coins, exiting at
  +/-8% or after 1000 slots.

Parameters were chosen from a local replay simulator over the published dev
dataset, scored on four 6-hour slices with a worst-slice penalty, preferring
parameter plateaus over dev-window maxima. No clock, randomness, environment,
or network access is used, so two executions produce identical action logs.

## Run

Requires Node 22.18 or later (TypeScript runs as-is, no build or install):

```sh
node main.ts
```

The bot reads one JSON line per harness message (`hello` / `batch` / `done`)
on stdin and writes one JSON reply line per batch on stdout.
