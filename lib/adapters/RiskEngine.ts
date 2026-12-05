import type {
  Conviction,
  EntryEvaluation,
  ExitInstruction,
  MarketSnapshot,
  PortfolioEvaluation,
  PortfolioState,
  RiskDecision,
  RiskRuleId,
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
  evaluateEntry(signal: TradeSignal, market: MarketSnapshot, portfolio: PortfolioState): EntryEvaluation;
  evaluatePortfolio(market: MarketSnapshot, portfolio: PortfolioState): PortfolioEvaluation;
}

export interface RiskConfig {
  /** Rule 1: ignore copy trades whose leader trade is below this USD size. */
  copyMinUsd: number;
  /** Rule 2: block entries into tokens whose holder count is surging. */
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

export class DefaultRiskEngine implements RiskEngine {
  /** Latched once a BTC drop triggers, so the 50% cut happens once per drop. */
  private btcCutActive = false;

  constructor(readonly config: RiskConfig = RISK_CONFIG) {}

  evaluateEntry(signal: TradeSignal, market: MarketSnapshot, portfolio: PortfolioState): EntryEvaluation {
    const cfg = this.config;
    const decisions: RiskDecision[] = [];
    const reject = (rule: RiskRuleId, detail: string): EntryEvaluation => {
      decisions.push(this.decision(rule, "reject", signal.symbol, detail, { signalId: signal.id }));
      return { approved: false, notional: 0, decisions };
    };

    const token = market.tokens.find((t) => t.symbol === signal.symbol);
    if (!token) return reject("POSITION_SIZING", `Unknown symbol ${signal.symbol}`);

    // Rule 5 (entry side): no new buys while a BTC drawdown cut is active, so the
    // 50% cut isn't immediately bought back. Lifts when the latch re-arms.
    if (this.btcCutActive) {
      return reject(
        "BTC_DRAWDOWN_CUT",
        `New buys paused until BTC is within ${pct(cfg.btcCut.rearmPct)} of its ${cfg.btcCut.windowTicks}-tick high`,
      );
    }

    // Rule 1: copy trades must mirror a leader trade of at least $100.
    if (signal.source === "copy") {
      const src = signal.copySourceUsd ?? 0;
      if (src < cfg.copyMinUsd) {
        return reject("COPY_MIN_SIZE", `Leader trade ${usd(src)} < ${usd(cfg.copyMinUsd)} minimum`);
      }
    }

    // Rule 2: FOMO holder guard. Block if holders grew too fast in the lookback window.
    const growth = holderGrowth(token.holderHistory, cfg.fomo.lookbackTicks);
    if (growth >= cfg.fomo.maxHolderGrowthPct) {
      return reject(
        "FOMO_HOLDER_GUARD",
        `Holders +${pct(growth)} in ${cfg.fomo.lookbackTicks} ticks (limit ${pct(cfg.fomo.maxHolderGrowthPct)})`,
      );
    }

    // Rule 3: 5/8/40% of equity by conviction, capped at 3% of market cap
    // (including what we already hold in that token) and by available cash.
    const equity = portfolioEquity(market, portfolio);
    const tierPct = cfg.sizing[signal.conviction];
    const desired = equity * tierPct;
    const held = portfolio.positions.filter((p) => p.symbol === token.symbol).reduce((sum, p) => sum + p.qty * token.price, 0);
    const mcapRoom = Math.max(0, token.marketCap * cfg.sizing.maxMcapPct - held);
    const notional = Math.min(desired, mcapRoom, portfolio.cash);

    if (notional < 1) {
      const why = mcapRoom < 1 ? `already at ${pct(cfg.sizing.maxMcapPct)} of market cap` : "no cash available";
      return reject("POSITION_SIZING", `Size 0: ${why}`);
    }

    if (notional < desired) {
      const capBy = notional === mcapRoom ? `${pct(cfg.sizing.maxMcapPct)} mcap cap (${usd(mcapRoom)})` : "available cash";
      decisions.push(
        this.decision(
          "POSITION_SIZING",
          "resize",
          signal.symbol,
          `${signal.conviction} tier ${pct(tierPct)} = ${usd(desired)} -> ${usd(notional)} by ${capBy}`,
          { signalId: signal.id },
        ),
      );
    } else {
      decisions.push(
        this.decision(
          "POSITION_SIZING",
          "approve",
          signal.symbol,
          `${signal.conviction} tier ${pct(tierPct)} of equity = ${usd(notional)}`,
          { signalId: signal.id },
        ),
      );
    }
    return { approved: true, notional, decisions };
  }

  evaluatePortfolio(market: MarketSnapshot, portfolio: PortfolioState): PortfolioEvaluation {
    const cfg = this.config;
    const decisions: RiskDecision[] = [];
    const exits: ExitInstruction[] = [];
    const prices = new Map(market.tokens.map((t) => [t.symbol, t.price]));

    // Rule 4: -20% hard stop, full close.
    const stopped = new Set<string>();
    for (const p of portfolio.positions) {
      const px = prices.get(p.symbol);
      if (px === undefined) continue;
      const ret = px / p.entryPrice - 1;
      if (ret <= cfg.hardStopPct) {
        const detail = `${pct(ret)} from entry ${fmtPx(p.entryPrice)} hit ${pct(cfg.hardStopPct)} stop`;
        exits.push({ positionId: p.id, symbol: p.symbol, fraction: 1, rule: "HARD_STOP", detail });
        decisions.push(this.decision("HARD_STOP", "close", p.symbol, detail, { positionId: p.id }));
        stopped.add(p.id);
      }
    }

    // Rule 5: BTC drops 1.5% from its rolling high -> cut all exposure by 50%, once per drop.
    const drawdown = btcDrawdown(market.btc.history, cfg.btcCut.windowTicks);
    if (!this.btcCutActive && drawdown >= cfg.btcCut.dropPct) {
      this.btcCutActive = true;
      const detail = `BTC -${pct(drawdown)} from ${cfg.btcCut.windowTicks}-tick high; cutting exposure ${pct(cfg.btcCut.reduceFraction)}`;
      for (const p of portfolio.positions) {
        if (stopped.has(p.id)) continue;
        exits.push({ positionId: p.id, symbol: p.symbol, fraction: cfg.btcCut.reduceFraction, rule: "BTC_DRAWDOWN_CUT", detail });
        decisions.push(this.decision("BTC_DRAWDOWN_CUT", "reduce", p.symbol, detail, { positionId: p.id }));
      }
      if (portfolio.positions.length === 0) {
        decisions.push(this.decision("BTC_DRAWDOWN_CUT", "reduce", "BTC", `${detail} (no open positions)`));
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
  const prices = new Map(market.tokens.map((t) => [t.symbol, t.price]));
  return portfolio.positions.reduce((sum, p) => sum + p.qty * (prices.get(p.symbol) ?? p.entryPrice), 0);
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
