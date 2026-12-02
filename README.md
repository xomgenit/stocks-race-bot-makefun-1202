# stocks-race-bot-makefun-1202

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/xomgenit/stocks-race-bot-makefun-1202/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/xomgenit/stocks-race-bot-makefun-1202/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

A slow cross-sectional trend-rotation bot for the four tokenized stocks NVDAX, QQQX, SPYX and TSLAX. On 1-minute pool bars most minutes are flat and a round trip pays ~30-42 bps, so fast signals bleed fees; this bot decides every 120 bars instead: it ranks the assets by trailing 240-bar return, buys only the top 2 whose 120-bar return also confirms the trend, scales in and out in two tranches, and protects every position with a 4% trailing stop checked on each bar. A small late-window top-up keeps the filled-trade count at the 20-trade guardrail without touching core positions.

Owner: xomgenit

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=x90fkarn&utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards</sub>
