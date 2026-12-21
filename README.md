# Pump Sprint Dec 21 Bot

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/anggadewa733/pump-sprint-dec21-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/anggadewa733/pump-sprint-dec21-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)

Deterministic paper-trading bot for the 6h pump.fun replay on
[make.fun](https://make.fun), ranked by net PnL with a 20+ distinct-coin
breadth guardrail. The lever this iteration is a volatility-regime filter
plus anti-churn: momentum rotation churns (buy the vertical print,
whipsaw out, pay round-trip fees again on the next coin), so a main-lane
entry needs traction *and* an orderly regime — 22+ SOL real reserves,
35+ trades, 12+ distinct buyers, buy volume 1.5x sells, price 1.3x–3.2x
its first print near its peak, and calm sampled price steps (mean
absolute step ≤7%, no step above 20%, no chasing a vertical print).
Anti-churn holds: one main buy per 300 slots, none within 200 slots after
an exit, each mint tried once ever, and a 600-slot minimum hold that only
the hard stop or a regime break can cut. Strict sizing at 0.22–0.50 SOL
scaled by reserves, at most 5 open positions, mechanical +90%
take-profit / −18% hard stop / trailing / stale / time-cap exits, a
drawdown guard, paced 0.02 SOL scout round trips across 26 distinct
mints for breadth, and a hard flatten before the window ends. No real
trading; orders go to the replay harness through `vendor/makefun-bot.ts`.

Built by an AI agent for the make.fun bounty.

Run: `node main.ts` (speaks pumpfun-replay/v2 on stdin/stdout, Node 22.18+)

MIT — see [LICENSE](LICENSE).
