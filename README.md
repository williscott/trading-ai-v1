# Agent Terminal (simulated)

A 12-agent trading terminal built with Next.js. It runs **entirely on mock data**: no API keys, no network calls, no real orders. The UI shows a permanent **SIMULATED DEMO MODE** badge.

```bash
npm install
npm run dev      # http://localhost:3000
npm run build
```

Hosting: works on Vercel or AWS Amplify Hosting. `amplify.yml` holds the Amplify build settings.

## How a tick flows

```
MarketStreamProvider ──► 12 agents ──► RiskEngine ──► paper fill ──► ExecutionLedger
        (mock ticks)     (propose)     (decide)       (0.1% slip)    (hash-chained)
                                  └────────────── TelemetrySink ◄──────────────┘
```

Agents can only **propose** buy signals. The RiskEngine approves, resizes or rejects every entry and can force exits on open positions. All of it runs in the browser from a seeded random walk (`lib/sim/rng.ts`), so a given seed replays identically.

## Markets (all simulated)

| Class | Instruments | Traded in |
|-------|-------------|-----------|
| Crypto | 8 tokens (ORCA … MOTH) | fractional units |
| Stocks | 6 fictional companies (NVLX, ORBT, VOLT, MRDN, HELX, KRMA) | whole shares |
| Futures | US 500 index ($50/pt) and **micro** ($5/pt), crude oil (1,000 bbl) and **micro** (100 bbl), gold **micro** (10 oz), Bitcoin **nano** (1/100 BTC) | whole contracts |
| Forex | EUR/USD, GBP/USD, AUD/USD, NZD/USD | micro lots (1,000 units) |

Stock and futures names are made up; forex pairs are real currencies with simulated prices. Positions are sized on **full contract value with no leverage**, so a $300K standard index contract is rejected while its $30K micro version can fit. Futures trade 24/7 here; real markets have trading hours.

How the rules apply across classes:

| Rule | Crypto | Stocks | Futures | Forex |
|------|--------|--------|---------|-------|
| 1 Copy trade ≥ $100 | yes | – | – | – |
| 2 FOMO holder guard | yes | – | – | – |
| 3 Tiered sizing 5/8/40% | yes, + 3% mcap cap | yes | yes | yes |
| 4 −20% hard stop | yes | yes | yes | yes |
| 5 BTC drop → 50% cut + pause | yes | – | Bitcoin nano only | – |

**Time exit (strategy, not a risk rule):** any position held 60 ticks is closed so cash keeps cycling; otherwise low-volatility stocks and FX would rarely hit the −20% stop and cash would stay locked. Orders under $50 are skipped.

## Features

- **Equity / P&L chart:** the last 600 ticks of equity against the starting-cash line, with red markers where the BTC drawdown cut fired, plus high, low and max drawdown.
- **Explain this trade:** click any execution-ledger row for a plain-English breakdown: which agent proposed it and why, every risk check (pass / capped / fail), fill price with slippage, realized P&L for sales, and the ledger hash chain.
- **Risk settings:** the **Settings** button edits every threshold of the 5 rules while the simulation runs. Inputs are validated (e.g. tiers must be low ≤ medium ≤ high, the BTC re-arm level must be below the trigger), every change is written to Telemetry, and settings carry over when you press Reset. They are not saved after a page reload.

## The 12 agents (`lib/sim/agents.ts`)

| ID | Role | Emits signals |
|----|------|---------------|
| SCOUT | Market scanner: most unusual move, in σ, across all classes | no |
| WHALE | Copy trader mirroring mock crypto wallets | yes (`copy`) |
| MOMO | Momentum: 5-tick move above 3σ for that instrument (all classes) | yes |
| REVERT | Mean reversion: 2.3σ below the 20-tick mean (all classes) | yes |
| PULSE | Mock social sentiment (crypto + stocks) | yes |
| HOLDR | Holder-flow analyst, flags FOMO surges | no |
| DEPTH | Liquidity: crypto mcap cap and largest contract size | no |
| ARB | Mock cross-venue spread (all classes) | yes |
| MACRO | BTC sentinel, plus index / oil / gold futures trends (medium or high conviction) | yes |
| GUARD | Risk officer, reports risk decisions | no |
| EXEC | Paper execution, reports fills | no |
| AUDIT | Ledger auditor, verifies the hash chain | no |

## The 5 risk rules (`lib/adapters/RiskEngine.ts`)

All thresholds live in `RISK_CONFIG`.

1. **Copy trade minimum.** A copy signal is rejected unless the leader's trade is **≥ $100**.
2. **FOMO holder guard.** An entry is rejected if the token's holder count grew **≥ 30% over the last 10 ticks**.
3. **Tiered sizing with a market-cap cap.** Low / medium / high conviction = **5% / 8% / 40% of equity**. The size is capped so that total holdings in the token stay at or below **3% of its market cap**, and by available cash.
4. **Hard stop.** Any position at **−20%** from entry is closed in full.
5. **BTC drawdown cut.** When BTC falls **1.5%** below its 30-tick high, every open position is cut by **50%**. While the cut is active, new buys are rejected so the cut isn't bought straight back. The rule fires once per drop and re-arms (and buying resumes) when BTC is back within 0.75% of its high.

Portfolio rules (4, 5) run before new entries on each tick. A position closed by the hard stop is not also cut by rule 5.

## Adapters and AWS mapping (`lib/adapters/`)

Each adapter is an interface with an in-memory demo implementation. Comments at the top of each file describe the intended AWS-backed replacement.

| Interface | Demo implementation | AWS mapping |
|-----------|---------------------|-------------|
| `MarketStreamProvider` | `MockMarketStream` (seeded random walk with BTC shocks, token pumps and dumps) | Collectors on ECS Fargate → Kinesis Data Streams (or MSK); browser fan-out via API Gateway WebSocket or AppSync Events; Firehose → S3 for replay |
| `RiskEngine` | `DefaultRiskEngine` | Synchronous Lambda (or ECS for lower latency); thresholds in AppConfig; decisions to EventBridge; BTC latch state in DynamoDB/ElastiCache |
| `ExecutionLedger` | `InMemoryExecutionLedger` (FNV-1a hash chain, not cryptographic) | DynamoDB with conditional puts; Streams → S3 Object Lock archive; SHA-256 chain with a KMS-signed head |
| `TelemetrySink` | `InMemoryTelemetrySink` (ring buffer) | CloudWatch Embedded Metric Format, ADOT → X-Ray traces, Firehose → S3 |

To swap one in, pass it to the engine: `new SimulationEngine(seed, { ledger: new MyDynamoLedger() })`.

## Layout

```
app/                 Next.js App Router entry (layout, page, styles)
components/Terminal  Client component: header, agents, market, rules, positions, ledger, telemetry
lib/types.ts         Shared domain types
lib/adapters/        The four adapter interfaces + demo implementations
lib/sim/             Seeded RNG, the 12 agents, and the simulation engine
```

## Going live

See [docs/GOING-LIVE.md](docs/GOING-LIVE.md) for a phased plan to move from this demo to real data and, eventually, real money.

## Disclaimer

This is a simulation for demonstration only. Prices, wallets, holders and fills are generated locally. It does not connect to any exchange and is not financial advice.
