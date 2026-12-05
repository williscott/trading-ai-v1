import type {
  Conviction,
  EntryEvaluation,
  ExitInstruction,
  MarketSnapshot,
  PortfolioEvaluation,
  PortfolioState,
  RiskDecision,
  RiskRuleId,
  Instrument,
  RiskCheck,
  TradeSignal,
} from "../types";
import { nextId } from "../sim/rng";

/**
 * RiskEngine: every entry signal and every open position passes through here.
 * Agents can only propose; the RiskEngine decides.
 *
 * AWS mapping (production):
 * - Runs as a synchronous AWS Lambda (or an ECS service if p99 latency must
 *   stay under ~10 ms) invoked by the execution service before any order.
 * - Thresholds in RISK_CONFIG load from AWS AppConfig so they can change with
 *   a validated, staged deployment rather than a code push.
 * - Every RiskDecision is published to Amazon EventBridge for alerting and is
 *   stored with the ledger for audit.
 * - Stateful pieces (the BTC drawdown latch) live in DynamoDB or ElastiCache
 *   so multiple instances agree.
 */
export interface RiskEngine {
  readonly config: RiskConfig;
  /** Replace thresholds at runtime. Throws if the config fails validateRiskConfig. */
  setConfig(config: RiskConfig): void;
  evaluateEntry(signal: TradeSignal, market: MarketSnapshot, portfolio: PortfolioState): EntryEvaluation;
  evaluatePortfolio(market: MarketSnapshot, portfolio: PortfolioState): PortfolioEvaluation;
}

export interface RiskConfig {
  /** Rule 1: ignore copy trades whose leader trade is below this USD size. */
  copyMinUsd: number;
  /** Rule 2: block crypto entries whose holder count is surging. */
  fomo: { lookbackTicks: number; maxHolderGrowthPct: number };
  /** Rule 3: conviction-tiered sizing as % of equity, capped at % of market cap. */
  sizing: Record<Conviction, number> & { maxMcapPct: number };
  /** Rule 4: close a position when it is down this much from entry. */
  hardStopPct: number;
  /**
   * Rule 5: cut every position by reduceFraction when BTC falls dropPct from its rolling high,
   * and reject new buys until BTC is back within rearmPct of that high.
   */
  btcCut: { dropPct: number; windowTicks: number; reduceFraction: number; rearmPct: number };
}

export const RISK_CONFIG: RiskConfig = {
  copyMinUsd: 100,
  fomo: { lookbackTicks: 10, maxHolderGrowthPct: 0.3 },
  sizing: { low: 0.05, medium: 0.08, high: 0.4, maxMcapPct: 0.03 },
  hardStopPct: -0.2,
  btcCut: { dropPct: 0.015, windowTicks: 30, reduceFraction: 0.5, rearmPct: 0.0075 },
};

/** Maximum history the mock stream keeps; windows can't look further back. */
export const MAX_WINDOW_TICKS = 60;

/** Returns human-readable problems; empty when the config is usable. */
export function validateRiskConfig(c: RiskConfig): string[] {
  const errors: string[] = [];
  const num = (v: number, label: string, min: number, max: number, int = false) => {
    if (!Number.isFinite(v) || v < min || v > max || (int && !Number.isInteger(v))) {
      errors.push(`${label} must be ${int ? "a whole number " : ""}between ${min} and ${max}`);
    }
  };
  num(c.copyMinUsd, "Copy trade minimum ($)", 0, 1_000_000);
  num(c.fomo.maxHolderGrowthPct, "FOMO holder growth limit", 0.01, 5);
  num(c.fomo.lookbackTicks, "FOMO lookback (ticks)", 1, MAX_WINDOW_TICKS - 1, true);
  num(c.sizing.low, "Low tier", 0.001, 1);
  num(c.sizing.medium, "Medium tier", 0.001, 1);
  num(c.sizing.high, "High tier", 0.001, 1);
  if (c.sizing.low > c.sizing.medium || c.sizing.medium > c.sizing.high) errors.push("Tiers must be low <= medium <= high");
  num(c.sizing.maxMcapPct, "Market cap cap", 0.001, 0.5);
  num(c.hardStopPct, "Hard stop", -0.99, -0.01);
  num(c.btcCut.dropPct, "BTC drop trigger", 0.001, 0.5);
  num(c.btcCut.rearmPct, "BTC re-arm level", 0, 0.5);
  if (c.btcCut.rearmPct >= c.btcCut.dropPct) errors.push("BTC re-arm level must be below the drop trigger");
  num(c.btcCut.windowTicks, "BTC window (ticks)", 2, MAX_WINDOW_TICKS, true);
  num(c.btcCut.reduceFraction, "Exposure cut", 0.05, 1);
  return errors;
}

export function cloneConfig(c: RiskConfig): RiskConfig {
  return { ...c, fomo: { ...c.fomo }, sizing: { ...c.sizing }, btcCut: { ...c.btcCut } };
}

/** Spend at most this share of cash on one entry, leaving room for slippage. */
const CASH_BUFFER = 0.995;
/** Skip dust orders. */
const MIN_ORDER_USD = 50;

export class DefaultRiskEngine implements RiskEngine {
  /** Latched once a BTC drop triggers, so the cut happens once per drop. */
  private btcCutActive = false;
  private cfg: RiskConfig;

  constructor(config: RiskConfig = RISK_CONFIG) {
    this.cfg = cloneConfig(config);
  }

  get config(): RiskConfig {
    return this.cfg;
  }

  setConfig(config: RiskConfig): void {
    const errors = validateRiskConfig(config);
    if (errors.length) throw new Error(`Invalid risk config: ${errors.join("; ")}`);
    this.cfg = cloneConfig(config);
  }

  evaluateEntry(signal: TradeSignal, market: MarketSnapshot, portfolio: PortfolioState): EntryEvaluation {
    const cfg = this.cfg;
    const decisions: RiskDecision[] = [];
    const checks: RiskCheck[] = [];
    const pass = (rule: RiskRuleId, detail: string) => checks.push({ rule, outcome: "pass", detail });
    const reject = (rule: RiskRuleId, detail: string): EntryEvaluation => {
      checks.push({ rule, outcome: "fail", detail });
      decisions.push(this.decision(rule, "reject", signal.symbol, detail, { signalId: signal.id }));
      return { approved: false, notional: 0, qty: 0, decisions, checks };
    };

    const inst = market.instruments.find((t) => t.symbol === signal.symbol);
    if (!inst) return reject("POSITION_SIZING", `Unknown symbol ${signal.symbol}`);

    // Rule 5 (entry side): no new crypto-linked buys while a BTC drawdown cut is
    // active, so the cut isn't immediately bought back. Lifts when the latch re-arms.
    if (!inst.cryptoLinked) {
      checks.push({ rule: "BTC_DRAWDOWN_CUT", outcome: "n/a", detail: `${inst.product} is not crypto-linked` });
    } else if (this.btcCutActive) {
      return reject(
        "BTC_DRAWDOWN_CUT",
        `New buys paused until BTC is within ${pct(cfg.btcCut.rearmPct)} of its ${cfg.btcCut.windowTicks}-tick high`,
      );
    } else pass("BTC_DRAWDOWN_CUT", "No BTC drawdown cut active, buying allowed");

    // Rule 1: copy trades (crypto wallets) must mirror a leader trade of at least the minimum.
    if (signal.source === "copy") {
      const src = signal.copySourceUsd ?? 0;
      if (src < cfg.copyMinUsd) {
        return reject("COPY_MIN_SIZE", `Leader trade ${usd(src)} < ${usd(cfg.copyMinUsd)} minimum`);
      }
      pass("COPY_MIN_SIZE", `Leader trade ${usd(src)} >= ${usd(cfg.copyMinUsd)} minimum`);
    } else {
      checks.push({ rule: "COPY_MIN_SIZE", outcome: "n/a", detail: "Not a copy trade" });
    }

    // Rule 2: FOMO holder guard. Block if holders grew too fast in the lookback window.
    // Only crypto has holder data.
    if (!inst.holderHistory) {
      checks.push({ rule: "FOMO_HOLDER_GUARD", outcome: "n/a", detail: `No holder data for ${inst.product.toLowerCase()}s` });
    } else {
      const growth = holderGrowth(inst.holderHistory, cfg.fomo.lookbackTicks);
      if (growth >= cfg.fomo.maxHolderGrowthPct) {
        return reject(
          "FOMO_HOLDER_GUARD",
          `Holders +${pct(growth)} in ${cfg.fomo.lookbackTicks} ticks (limit ${pct(cfg.fomo.maxHolderGrowthPct)})`,
        );
      }
      pass(
        "FOMO_HOLDER_GUARD",
        `Holders ${growth >= 0 ? "+" : "-"}${pct(Math.abs(growth))} in ${cfg.fomo.lookbackTicks} ticks, under the ${pct(cfg.fomo.maxHolderGrowthPct)} limit`,
      );
    }

    // Rule 3: tiered % of equity by conviction, sized on full contract value
    // (no leverage). Crypto is also capped at a % of market cap (including what we
    // already hold). Everything is capped by cash, leaving room for slippage.
    // Lot-based products round down to whole contracts / shares / micro lots.
    const equity = portfolioEquity(market, portfolio);
    const tierPct = cfg.sizing[signal.conviction];
    const desired = equity * tierPct;
    const unitValue = inst.price * inst.multiplier;
    const held = portfolio.positions.filter((p) => p.symbol === inst.symbol).reduce((sum, p) => sum + p.qty * unitValue, 0);
    const mcapRoom = inst.marketCap !== undefined ? Math.max(0, inst.marketCap * cfg.sizing.maxMcapPct - held) : Infinity;
    const cashRoom = portfolio.cash * CASH_BUFFER;
    const allowed = Math.min(desired, mcapRoom, cashRoom);

    if (allowed < MIN_ORDER_USD) {
      const why =
        mcapRoom < MIN_ORDER_USD
          ? `already at ${pct(cfg.sizing.maxMcapPct)} of market cap`
          : cashRoom < MIN_ORDER_USD
            ? "not enough cash"
            : "below minimum order";
      return reject("POSITION_SIZING", `Size ${usd(allowed)} under ${usd(MIN_ORDER_USD)} minimum: ${why}`);
    }

    let qty = allowed / unitValue;
    if (inst.lotStep > 0) {
      qty = Math.floor(qty / inst.lotStep) * inst.lotStep;
      if (qty <= 0) {
        const one = unitValue * inst.lotStep;
        return reject("POSITION_SIZING", `1 ${lotName(inst)} = ${usd(one)}, more than the ${usd(allowed)} allowed`);
      }
    }
    const notional = qty * unitValue;
    const lotNote = inst.lotStep > 0 ? ` (${fmtQty(qty, inst)})` : "";

    if (allowed < desired || notional < desired * 0.98) {
      const capBy =
        allowed === mcapRoom
          ? `${pct(cfg.sizing.maxMcapPct)} mcap cap (${usd(mcapRoom)})`
          : allowed === cashRoom
            ? "available cash"
            : `whole ${lotName(inst)}s`;
      const detail = `${signal.conviction} tier ${pct(tierPct)} = ${usd(desired)} -> ${usd(notional)}${lotNote} by ${capBy}`;
      checks.push({ rule: "POSITION_SIZING", outcome: "capped", detail });
      decisions.push(this.decision("POSITION_SIZING", "resize", signal.symbol, detail, { signalId: signal.id }));
    } else {
      const detail = `${signal.conviction} tier ${pct(tierPct)} of equity = ${usd(notional)}${lotNote}`;
      pass("POSITION_SIZING", detail);
      decisions.push(this.decision("POSITION_SIZING", "approve", signal.symbol, detail, { signalId: signal.id }));
    }
    return { approved: true, notional, qty, decisions, checks };
  }

  evaluatePortfolio(market: MarketSnapshot, portfolio: PortfolioState): PortfolioEvaluation {
    const cfg = this.cfg;
    const decisions: RiskDecision[] = [];
    const exits: ExitInstruction[] = [];
    const bySymbol = new Map(market.instruments.map((t) => [t.symbol, t]));

    // Rule 4: -20% hard stop, full close.
    const stopped = new Set<string>();
    for (const p of portfolio.positions) {
      const px = bySymbol.get(p.symbol)?.price;
      if (px === undefined) continue;
      const ret = px / p.entryPrice - 1;
      if (ret <= cfg.hardStopPct) {
        const detail = `${pct(ret)} from entry ${fmtPx(p.entryPrice)} hit ${pct(cfg.hardStopPct)} stop`;
        exits.push({ positionId: p.id, symbol: p.symbol, fraction: 1, rule: "HARD_STOP", detail });
        decisions.push(this.decision("HARD_STOP", "close", p.symbol, detail, { positionId: p.id }));
        stopped.add(p.id);
      }
    }

    // Rule 5: BTC drops from its rolling high -> cut crypto-linked exposure, once per drop.
    const drawdown = btcDrawdown(market.btc.history, cfg.btcCut.windowTicks);
    if (!this.btcCutActive && drawdown >= cfg.btcCut.dropPct) {
      this.btcCutActive = true;
      const detail = `BTC -${pct(drawdown)} from ${cfg.btcCut.windowTicks}-tick high; cutting crypto exposure ${pct(cfg.btcCut.reduceFraction)}`;
      const linked = portfolio.positions.filter((p) => bySymbol.get(p.symbol)?.cryptoLinked);
      for (const p of linked) {
        if (stopped.has(p.id)) continue;
        exits.push({ positionId: p.id, symbol: p.symbol, fraction: cfg.btcCut.reduceFraction, rule: "BTC_DRAWDOWN_CUT", detail });
        decisions.push(this.decision("BTC_DRAWDOWN_CUT", "reduce", p.symbol, detail, { positionId: p.id }));
      }
      if (linked.length === 0) {
        decisions.push(this.decision("BTC_DRAWDOWN_CUT", "reduce", "BTC", `${detail} (no crypto positions)`));
      }
    } else if (this.btcCutActive && drawdown < cfg.btcCut.rearmPct) {
      this.btcCutActive = false;
    }

    return { exits, decisions, btcDrawdownPct: drawdown, btcCutActive: this.btcCutActive };
  }

  private decision(
    rule: RiskRuleId,
    action: RiskDecision["action"],
    symbol: string,
    detail: string,
    extra: Partial<RiskDecision> = {},
  ): RiskDecision {
    return { id: nextId("risk"), ts: Date.now(), rule, action, symbol, detail, ...extra };
  }
}

export function portfolioEquity(market: MarketSnapshot, portfolio: PortfolioState): number {
  return portfolio.cash + portfolioExposure(market, portfolio);
}

export function portfolioExposure(market: MarketSnapshot, portfolio: PortfolioState): number {
  const bySymbol = new Map(market.instruments.map((t) => [t.symbol, t]));
  return portfolio.positions.reduce((sum, p) => {
    const inst = bySymbol.get(p.symbol);
    return sum + p.qty * (inst?.price ?? p.entryPrice) * (inst?.multiplier ?? 1);
  }, 0);
}

/** "contract", "share", "micro lot" or "unit". */
export function lotName(inst: Instrument): string {
  if (inst.assetClass === "future") return "contract";
  if (inst.assetClass === "stock") return "share";
  if (inst.assetClass === "forex") return "micro lot";
  return "unit";
}

/** Quantity in the product's own units, e.g. "3 contracts", "12 micro lots (12,000 units)". */
export function fmtQty(qty: number, inst: Instrument): string {
  if (inst.lotStep === 0) return qty.toLocaleString("en-US", { maximumFractionDigits: 4 });
  const lots = Math.round(qty / inst.lotStep);
  const name = `${lotName(inst)}${lots === 1 ? "" : "s"}`;
  return inst.lotStep === 1 ? `${lots} ${name}` : `${lots} ${name} (${qty.toLocaleString("en-US")} units)`;
}

/** Fractional growth of holders over the last `lookback` ticks. */
export function holderGrowth(history: number[], lookback: number): number {
  if (history.length < 2) return 0;
  const start = history[Math.max(0, history.length - 1 - lookback)];
  const end = history[history.length - 1];
  return start > 0 ? end / start - 1 : 0;
}

/** Positive fraction: how far the latest BTC price is below the rolling high. */
export function btcDrawdown(history: number[], window: number): number {
  if (history.length === 0) return 0;
  const slice = history.slice(-window);
  const high = Math.max(...slice);
  const last = history[history.length - 1];
  return high > 0 ? Math.max(0, 1 - last / high) : 0;
}

const usd = (n: number) => `$${n.toLocaleString("en-US", { maximumFractionDigits: 0 })}`;
const pct = (n: number) => `${(n * 100).toFixed(n !== 0 && Math.abs(n) < 0.1 ? 1 : 0)}%`;
const fmtPx = (n: number) => (n >= 1 ? n.toFixed(2) : n.toPrecision(3));
