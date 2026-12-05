import type { MarketSnapshot, Token } from "../types";
import { createRng, gaussian, type Rng } from "../sim/rng";

/**
 * MarketStreamProvider: source of market ticks (BTC + tracked tokens).
 *
 * AWS mapping (production):
 * - Ingest: exchange / on-chain WebSocket collectors running on ECS Fargate
 *   publish normalized ticks to Amazon Kinesis Data Streams (or Amazon MSK
 *   if the team already runs Kafka). Partition key = symbol.
 * - Fan-out to browsers: API Gateway WebSocket API or AWS AppSync Events,
 *   fed by a Lambda consumer on the stream.
 * - Replay / backtest: Kinesis Data Firehose -> S3 (Parquet), queried with Athena.
 * - Exchange API keys would live in AWS Secrets Manager. This demo has none.
 *
 * The demo implementation below is a seeded random walk. No network calls.
 */
export interface MarketStreamProvider {
  readonly name: string;
  subscribe(listener: (snapshot: MarketSnapshot) => void): () => void;
  start(intervalMs: number): void;
  stop(): void;
  isRunning(): boolean;
  /** Advance one tick synchronously and notify listeners. */
  step(): MarketSnapshot;
  snapshot(): MarketSnapshot;
}

const HISTORY = 60;
const BTC_START = 97_250;

interface TokenSeed {
  symbol: string;
  name: string;
  price: number;
  supply: number;
  holders: number;
  vol: number;
  beta: number;
}

const TOKEN_SEEDS: TokenSeed[] = [
  { symbol: "ORCA", name: "Orca Protocol", price: 0.84, supply: 1_000_000_000, holders: 182_000, vol: 0.006, beta: 1.1 },
  { symbol: "KITE", name: "Kite Network", price: 12.4, supply: 800_000, holders: 41_200, vol: 0.008, beta: 1.3 },
  { symbol: "DRIFT", name: "Drift Labs", price: 0.12, supply: 50_000_000, holders: 22_800, vol: 0.011, beta: 1.4 },
  { symbol: "NOVA", name: "Nova Finance", price: 1.92, supply: 2_500_000, holders: 9_400, vol: 0.013, beta: 1.6 },
  { symbol: "ZEPH", name: "Zephyr", price: 0.0078, supply: 200_000_000, holders: 6_100, vol: 0.016, beta: 1.8 },
  { symbol: "PEPU", name: "Pepe Unchained (mock)", price: 0.0021, supply: 420_000_000, holders: 3_900, vol: 0.02, beta: 2.0 },
  { symbol: "GLYPH", name: "Glyph", price: 0.034, supply: 12_000_000, holders: 2_300, vol: 0.022, beta: 2.1 },
  { symbol: "MOTH", name: "Moth", price: 0.00042, supply: 600_000_000, holders: 1_150, vol: 0.026, beta: 2.3 },
];

type EventKind = "pump" | "dump";
interface ActiveEvent {
  kind: EventKind;
  ticksLeft: number;
}

/** Mock stream: random walk with scripted-by-chance BTC shocks, token pumps and dumps. */
export class MockMarketStream implements MarketStreamProvider {
  readonly name = "MockMarketStream (seeded random walk)";
  private rng: Rng;
  private listeners = new Set<(s: MarketSnapshot) => void>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private state: MarketSnapshot;
  private seeds = new Map<string, TokenSeed>();
  private events = new Map<string, ActiveEvent>();
  private btcShockTicks = 0;

  constructor(seed = 42) {
    this.rng = createRng(seed);
    const now = Date.now();
    this.state = {
      tick: 0,
      ts: now,
      btc: { price: BTC_START, history: [BTC_START] },
      tokens: TOKEN_SEEDS.map((s): Token => {
        this.seeds.set(s.symbol, s);
        return {
          symbol: s.symbol,
          name: s.name,
          price: s.price,
          supply: s.supply,
          marketCap: s.price * s.supply,
          holders: s.holders,
          priceHistory: [s.price],
          holderHistory: [s.holders],
        };
      }),
    };
  }

  subscribe(listener: (snapshot: MarketSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  start(intervalMs: number): void {
    this.stop();
    this.timer = setInterval(() => this.step(), intervalMs);
  }

  stop(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }

  isRunning(): boolean {
    return this.timer !== null;
  }

  snapshot(): MarketSnapshot {
    return this.state;
  }

  step(): MarketSnapshot {
    const prev = this.state;
    const rng = this.rng;

    // BTC: low-vol walk. ~0.6% chance per tick to start a 5-tick shock of
    // roughly -0.45%/tick (about -2.2% total) so the BTC drawdown rule fires
    // every couple of minutes at 1x without keeping buys paused most of the time.
    if (this.btcShockTicks === 0 && rng() < 0.006) this.btcShockTicks = 5;
    // Weak pull toward the start price keeps long sessions from trending away.
    let btcRet = gaussian(rng) * 0.0009 + (BTC_START / prev.btc.price - 1) * 0.01;
    if (this.btcShockTicks > 0) {
      btcRet = -0.0045 + gaussian(rng) * 0.0005;
      this.btcShockTicks -= 1;
    }
    const btcPrice = prev.btc.price * (1 + btcRet);

    const tokens = prev.tokens.map((t): Token => {
      const seed = this.seeds.get(t.symbol)!;
      let ev = this.events.get(t.symbol);
      if (!ev) {
        const r = rng();
        if (r < 0.01) ev = { kind: "pump", ticksLeft: 6 };
        else if (r < 0.018) ev = { kind: "dump", ticksLeft: 5 };
        if (ev) this.events.set(t.symbol, ev);
      }

      let ret = gaussian(rng) * seed.vol + seed.beta * btcRet + (seed.price / t.price - 1) * 0.01;
      let holderGrowth = 0.0004 + gaussian(rng) * 0.002;
      if (ev) {
        if (ev.kind === "pump") {
          ret += 0.04;
          holderGrowth += 0.06; // new-holder rush, what the FOMO guard watches
        } else {
          ret -= 0.06;
          holderGrowth -= 0.01;
        }
        ev.ticksLeft -= 1;
        if (ev.ticksLeft <= 0) this.events.delete(t.symbol);
      }

      const price = Math.max(t.price * (1 + ret), t.price * 0.5, 1e-9);
      const holders = Math.max(10, Math.round(t.holders * (1 + holderGrowth)));
      return {
        ...t,
        price,
        marketCap: price * t.supply,
        holders,
        priceHistory: pushBounded(t.priceHistory, price),
        holderHistory: pushBounded(t.holderHistory, holders),
      };
    });

    this.state = {
      tick: prev.tick + 1,
      ts: Date.now(),
      btc: { price: btcPrice, history: pushBounded(prev.btc.history, btcPrice) },
      tokens,
    };
    for (const l of this.listeners) l(this.state);
    return this.state;
  }
}

function pushBounded(arr: number[], v: number): number[] {
  const next = arr.length >= HISTORY ? arr.slice(arr.length - HISTORY + 1) : arr.slice();
  next.push(v);
  return next;
}
