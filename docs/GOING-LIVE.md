# Going live: step-by-step plan

This is a plan only. Nothing in this repo trades real money. Each phase has an exit check, and you shouldn't start the next phase until the current one passes.

> Not legal or financial advice. If clients will use this, talk to a lawyer and an accountant in your country **before Phase 4**.

## Phase 0: Decide what "real" means (1–2 days)

Answer these first, because they change everything after:

- **Whose money?** Only your own, or clients' money? Trading or managing money for other people is regulated in most countries (for example investment adviser, broker or money-transmitter rules). Showing clients a demo or read-only dashboard is far simpler than trading for them.
- **Which venue?** A centralized exchange (Coinbase, Kraken, Binance…) or on-chain DEX trading. The copy-trading and holder rules assume on-chain data, so you may need both a data source and an exchange.
- **How much at risk?** Pick a hard monthly loss limit you can afford to lose completely.

**Exit check:** written answers to all three, and legal advice if clients are involved.

## Phase 1: Real data, fake money (2–4 weeks)

Replace only `MarketStreamProvider` with real market data. Keep paper fills.

1. Pick a data provider for prices, market cap and holder counts, plus leader-wallet trades for copy trading.
2. Build a real `MarketStreamProvider`: an ingest service on ECS Fargate → Kinesis Data Streams → browser via API Gateway WebSocket.
3. Store provider API keys in **AWS Secrets Manager**. Never in code, `.env` files in git, or the browser.
4. Record every tick to S3 (Firehose) so you can replay any day later.

**Exit check:** the terminal runs 2 weeks on live data with no crashes or data gaps, and the five rules fire when they should.

## Phase 2: Backtest and tune (2–4 weeks)

1. Replay months of recorded or historical data through the same `RiskEngine`.
2. Measure: total return, worst drawdown, win rate, and how often each rule fires.
3. Tune thresholds in `RISK_CONFIG`, then move them to **AWS AppConfig** so changes are reviewed and rolled out gradually.
4. Add **fees and realistic slippage**. Small-cap tokens often cost far more than the 0.1% the demo uses.

**Exit check:** the strategy is profitable after fees on data it wasn't tuned on, with a worst drawdown you can accept.

## Phase 3: Production backend (3–6 weeks)

Move the other three adapters to AWS:

| Adapter | Build |
|---------|-------|
| `RiskEngine` | Server-side Lambda or ECS service. **The browser must never be able to place or approve orders.** |
| `ExecutionLedger` | DynamoDB with conditional writes, Streams → S3 Object Lock, SHA-256 chain signed with KMS |
| `TelemetrySink` | CloudWatch metrics + alarms (losses, rule hits, data gaps), X-Ray tracing |

Also required:

- **Kill switch:** one button or alarm that cancels all orders and stops trading.
- **Daily loss limit:** stop trading for the day after a set loss.
- **Login** for the UI (Amazon Cognito) with MFA. Clients get **read-only** views.
- Exchange keys with **trade-only permission, withdrawals disabled**, and an IP allowlist.
- Tests for every risk rule, run in CI before each deploy.

**Exit check:** a security review, a tested kill switch, and alarms that reach your phone.

## Phase 4: Small real money (4+ weeks)

1. Fund the account with a small amount you can lose entirely.
2. Run side by side with paper trading and compare fills, slippage and P&L every day.
3. Remove the **SIMULATED DEMO MODE** badge only for this live account, and show a clear **LIVE** badge instead. Keep the demo running separately.

**Exit check:** a month where live results match paper results closely and nothing unexpected happened.

## Phase 5: Scale slowly

Increase capital in small steps, review monthly, and keep the kill switch and loss limits in place.

## What clients should see

For clients, the safest first product is a **read-only neon dashboard**: positions, P&L and risk decisions, with no buttons that move money. Show "LIVE" or "DEMO" clearly at all times, show past performance with a disclaimer, and never let the client UI talk directly to the exchange.
