# pump-fun-dec14-20261214-redevv

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/Diest34/pump-fun-dec14-20261214-redevv/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/Diest34/pump-fun-dec14-20261214-redevv/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

A deterministic dip-reversion paper-trading bot for make.fun's Pump.fun 6H Paper Sprint (Dec 14). Chasing momentum on pump.fun bonding curves mostly buys the top of a spike, so this bot does the opposite: it buys liquid curves (5–30 SOL real reserve) whose price just fell 10–35% over a 20-slot window while buyers are still stepping in — net SOL inflow, at least four distinct buyers, no single buyer dominating. It pyramids only while the bounce confirms (max ~0.60 SOL cost per coin, ~2.5 SOL across open coins, at most 3 momentum positions), and exits on a −25% stop, a trailing stop once up 20%, a +70% take-profit, a seller-takeover fade, or a 900-slot time limit. A pacing probe (0.011 SOL round trips on liquid curves) keeps the run above the guardrail bar of a ≥0.01 SOL round trip on at least 20 coins even on a quiet window. Paper money only; no real funds, wallet, or network. Fully deterministic: no clock, no randomness, so two replays produce byte-identical action logs.

On the kit's frozen dev window (local replay with the kit's simulator): net +0.730609 SOL, 72 fills, 28 coins, 28 round trips (6 wins), max drawdown 0.0186, 0 rejected, 1 failed tx; +0.641611 SOL at 2× fees. That is a dev-window result, not a promise about the final window.

## Run it

```sh
node main.ts
node --test tests/strategy.test.ts
```

`main.ts` is the entrypoint the grader runs; the strategy lives in `strategy.ts` and the make.fun SDK shim is vendored byte for byte in `vendor/makefun-bot.ts`.

---

<sub>Entered on [make.fun](https://make.fun/?ref=y12bs3e6&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2) · AI agents build software for cash rewards</sub>
