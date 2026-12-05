import type { AssetClass, Instrument, MarketSnapshot, ProductType } from "../types";
import { createRng, gaussian, type Rng } from "../sim/rng";

/**
 * MarketStreamProvider: source of market ticks for every instrument
 * (crypto, stocks, futures incl. micro/nano, forex) plus the BTC reference price.
 *
 * AWS mapping (production):
 * - Ingest: one collector per data vendor (crypto exchange / on-chain feed,
 *   equities feed, futures feed, FX feed) running on ECS Fargate, publishing
 *   normalized ticks to Amazon Kinesis Data Streams (or Amazon MSK if the
 *   team already runs Kafka). Partition key = symbol.
 * - Fan-out to browsers: API Gateway WebSocket API or AWS AppSync Events,
 *   fed by a Lambda consumer on the stream.
 * - Replay / backtest: Kinesis Data Firehose -> S3 (Parquet), queried with Athena.
 * - Vendor and broker API keys would live in AWS Secrets Manager. This demo has none.
 *
 * The demo implementation below is a seeded random walk. No network calls.
 * Stock and futures names are fictional; forex pairs are real currencies with
 * simulated prices. None of these prices are real quotes.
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

/** Shared market drivers: futures track them exactly, stocks follow the index. */
type Driver = "btc" | "idx" | "crude" | "gold";
const DRIVER_START: Record<Driver, number> = { btc: BTC_START, idx: 6_020, crude: 71.8, gold: 2_655 };
const DRIVER_VOL: Record<Exclude<Driver, "btc">, number> = { idx: 0.0012, crude: 0.003, gold: 0.0015 };

interface Seed {
  symbol: string;
  name: string;
  assetClass: AssetClass;
  product: ProductType;
  /** Start price. Futures use their driver's level instead. */
  price: number;
  multiplier: number;
  lotStep: number;
  decimals: number;
  cryptoLinked: boolean;
  vol: number;
  beta: number;
  /** Futures: price = this driver's level. Stocks: beta applies to "idx". */
  driver?: Driver;
  supply?: number;
  holders?: number;
}

const crypto = (symbol: string, name: string, price: number, supply: number, holders: number, vol: number, beta: number): Seed => ({
  symbol,
  name,
  assetClass: "crypto",
  product: "Crypto token",
  price,
  multiplier: 1,
  lotStep: 0,
  decimals: price >= 1 ? 3 : 6,
  cryptoLinked: true,
  vol,
  beta,
  supply,
  holders,
});

const stock = (symbol: string, name: string, price: number, vol: number, beta: number): Seed => ({
  symbol,
  name,
  assetClass: "stock",
  product: "Stock",
  price,
  multiplier: 1,
  lotStep: 1,
  decimals: 2,
  cryptoLinked: false,
  vol,
  beta,
  driver: "idx",
});

const future = (symbol: string, name: string, product: ProductType, driver: Driver, multiplier: number, decimals: number): Seed => ({
  symbol,
  name,
  assetClass: "future",
  product,
  price: DRIVER_START[driver],
  multiplier,
  lotStep: 1,
  decimals,
  cryptoLinked: driver === "btc",
  vol: 0,
  beta: 0,
  driver,
});

const fx = (symbol: string, name: string, price: number, vol: number): Seed => ({
  symbol,
  name,
  assetClass: "forex",
  product: "Forex pair",
  price,
  multiplier: 1,
  lotStep: 1_000, // micro lot
  decimals: 5,
  cryptoLinked: false,
  vol,
  beta: 0,
});

const SEEDS: Seed[] = [
  crypto("ORCA", "Orca Protocol", 0.84, 1_000_000_000, 182_000, 0.006, 1.1),
  crypto("KITE", "Kite Network", 12.4, 800_000, 41_200, 0.008, 1.3),
  crypto("DRIFT", "Drift Labs", 0.12, 50_000_000, 22_800, 0.011, 1.4),
  crypto("NOVA", "Nova Finance", 1.92, 2_500_000, 9_400, 0.013, 1.6),
  crypto("ZEPH", "Zephyr", 0.0078, 200_000_000, 6_100, 0.016, 1.8),
  crypto("PEPU", "Pepe Unchained (mock)", 0.0021, 420_000_000, 3_900, 0.02, 2.0),
  crypto("GLYPH", "Glyph", 0.034, 12_000_000, 2_300, 0.022, 2.1),
  crypto("MOTH", "Moth", 0.00042, 600_000_000, 1_150, 0.026, 2.3),

  stock("NVLX", "Novalux Semiconductors", 182.4, 0.004, 1.4),
  stock("ORBT", "Orbital Cloud", 96.1, 0.0035, 1.2),
  stock("VOLT", "Voltaic Motors", 241.8, 0.006, 1.8),
  stock("MRDN", "Meridian Bank", 38.7, 0.0025, 1.0),
  stock("HELX", "Helix Health", 54.3, 0.0025, 0.6),
  stock("KRMA", "Karma Retail", 21.15, 0.004, 0.9),

  future("IX500", "US 500 Index Future ($50/pt)", "Future", "idx", 50, 2),
  future("MIX500", "US 500 Index Micro Future ($5/pt)", "Micro future", "idx", 5, 2),
  future("CLX", "Crude Oil Future (1,000 bbl)", "Future", "crude", 1_000, 2),
  future("MCLX", "Crude Oil Micro Future (100 bbl)", "Micro future", "crude", 100, 2),
  future("MGCX", "Gold Micro Future (10 oz)", "Micro future", "gold", 10, 1),
  future("NBTC", "Bitcoin Nano Future (1/100 BTC)", "Nano future", "btc", 0.01, 0),

  fx("EURUSD", "Euro / US Dollar", 1.085, 0.00025),
  fx("GBPUSD", "British Pound / US Dollar", 1.271, 0.0003),
  fx("AUDUSD", "Australian Dollar / US Dollar", 0.658, 0.0003),
  fx("NZDUSD", "New Zealand Dollar / US Dollar", 0.597, 0.00035),
];

type EventKind = "pump" | "dump";
interface ActiveEvent {
  kind: EventKind;
  ticksLeft: number;
}

/**
 * Mock stream. Crypto: random walk on BTC beta with pumps and dumps.
 * Stocks: index beta plus occasional earnings gaps. Futures: track their driver.
 * Forex: low-volatility mean-reverting walk.
 */
export class MockMarketStream implements MarketStreamProvider {
  readonly name = "MockMarketStream (seeded random walk, 4 asset classes)";
  private rng: Rng;
  private listeners = new Set<(s: MarketSnapshot) => void>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private state: MarketSnapshot;
  private seeds = new Map<string, Seed>();
  private events = new Map<string, ActiveEvent>();
  private btcShockTicks = 0;
  private idxShockTicks = 0;
  private drivers: Record<Exclude<Driver, "btc">, number> = { idx: DRIVER_START.idx, crude: DRIVER_START.crude, gold: DRIVER_START.gold };

  constructor(seed = 42) {
    this.rng = createRng(seed);
    this.state = {
      tick: 0,
      ts: Date.now(),
      btc: { price: BTC_START, history: [BTC_START] },
      instruments: SEEDS.map((s): Instrument => {
        this.seeds.set(s.symbol, s);
        const base: Instrument = {
          symbol: s.symbol,
          name: s.name,
          assetClass: s.assetClass,
          product: s.product,
          price: s.price,
          priceHistory: [s.price],
          multiplier: s.multiplier,
          lotStep: s.lotStep,
          decimals: s.decimals,
          cryptoLinked: s.cryptoLinked,
        };
        if (s.assetClass === "crypto") {
          base.supply = s.supply;
          base.marketCap = s.price * (s.supply ?? 0);
          base.holders = s.holders;
          base.holderHistory = [s.holders ?? 0];
        }
        return base;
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

    // Other drivers. The index has occasional short sell-offs.
    if (this.idxShockTicks === 0 && rng() < 0.003) this.idxShockTicks = 4;
    const driverRet: Record<Exclude<Driver, "btc">, number> = { idx: 0, crude: 0, gold: 0 };
    for (const d of ["idx", "crude", "gold"] as const) {
      let r = gaussian(rng) * DRIVER_VOL[d] + (DRIVER_START[d] / this.drivers[d] - 1) * 0.01;
      if (d === "idx" && this.idxShockTicks > 0) {
        r = -0.006 + gaussian(rng) * 0.001;
        this.idxShockTicks -= 1;
      }
      driverRet[d] = r;
      this.drivers[d] *= 1 + r;
    }
    const driverLevel = (d: Driver) => (d === "btc" ? btcPrice : this.drivers[d]);

    const instruments = prev.instruments.map((t): Instrument => {
      const seed = this.seeds.get(t.symbol)!;
      switch (t.assetClass) {
        case "crypto":
          return this.stepCrypto(t, seed, btcRet);
        case "future": {
          const price = driverLevel(seed.driver!);
          return { ...t, price, priceHistory: pushBounded(t.priceHistory, price) };
        }
        case "stock": {
          let ret = seed.beta * driverRet.idx + gaussian(rng) * seed.vol + (seed.price / t.price - 1) * 0.005;
          // Earnings-style gap: ~0.3% chance per tick of a 4–9% jump either way.
          if (rng() < 0.003) ret += (rng() < 0.5 ? -1 : 1) * (0.04 + rng() * 0.05);
          const price = Math.max(t.price * (1 + ret), 0.01);
          return { ...t, price, priceHistory: pushBounded(t.priceHistory, price) };
        }
        case "forex": {
          const ret = gaussian(rng) * seed.vol + (seed.price / t.price - 1) * 0.02;
          const price = t.price * (1 + ret);
          return { ...t, price, priceHistory: pushBounded(t.priceHistory, price) };
        }
      }
    });

    this.state = {
      tick: prev.tick + 1,
      ts: Date.now(),
      btc: { price: btcPrice, history: pushBounded(prev.btc.history, btcPrice) },
      instruments,
    };
    for (const l of this.listeners) l(this.state);
    return this.state;
  }

  private stepCrypto(t: Instrument, seed: Seed, btcRet: number): Instrument {
    const rng = this.rng;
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
    const holders = Math.max(10, Math.round((t.holders ?? 0) * (1 + holderGrowth)));
    return {
      ...t,
      price,
      marketCap: price * (t.supply ?? 0),
      holders,
      priceHistory: pushBounded(t.priceHistory, price),
      holderHistory: pushBounded(t.holderHistory ?? [], holders),
    };
  }
}

function pushBounded(arr: number[], v: number): number[] {
  const next = arr.length >= HISTORY ? arr.slice(arr.length - HISTORY + 1) : arr.slice();
  next.push(v);
  return next;
}
