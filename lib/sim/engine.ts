import type { MarketStreamProvider } from "../adapters/MarketStreamProvider";
import { MockMarketStream } from "../adapters/MarketStreamProvider";
import type { RiskEngine } from "../adapters/RiskEngine";
import { DefaultRiskEngine, portfolioEquity, portfolioExposure } from "../adapters/RiskEngine";
import type { ExecutionLedger } from "../adapters/ExecutionLedger";
import { InMemoryExecutionLedger } from "../adapters/ExecutionLedger";
import type { TelemetrySink } from "../adapters/TelemetrySink";
import { InMemoryTelemetrySink } from "../adapters/TelemetrySink";
import type {
  ExitInstruction,
  LedgerEntry,
  MarketSnapshot,
  Order,
  PortfolioState,
  RiskDecision,
  TelemetryEvent,
  TradeSignal,
} from "../types";
import { createAgents, type Agent, type AgentState, type EngineStats } from "./agents";
import { createRng, nextId, type Rng } from "./rng";

export const STARTING_CASH = 100_000;
/** Simulated slippage applied to every paper fill. */
const SLIPPAGE = 0.001;

export interface Adapters {
  market: MarketStreamProvider;
  risk: RiskEngine;
  ledger: ExecutionLedger;
  telemetry: TelemetrySink;
}

export interface EngineView {
  tick: number;
  running: boolean;
  market: MarketSnapshot;
  agents: AgentState[];
  portfolio: PortfolioState;
  equity: number;
  exposure: number;
  exposurePct: number;
  btcDrawdownPct: number;
  btcCutActive: boolean;
  decisions: RiskDecision[];
  ledger: LedgerEntry[];
  telemetry: TelemetryEvent[];
  stats: EngineStats;
  adapterNames: Record<keyof Adapters, string>;
}

/**
 * Orchestrates one tick: market -> 12 agents -> RiskEngine -> paper fills
 * -> ExecutionLedger -> TelemetrySink. Runs entirely in the browser.
 */
export class SimulationEngine {
  readonly adapters: Adapters;
  private agents: Agent[] = createAgents();
  private agentStates: AgentState[];
  private rng: Rng;
  private portfolio: PortfolioState = { cash: STARTING_CASH, realizedPnl: 0, positions: [] };
  private decisions: RiskDecision[] = [];
  private stats: EngineStats = {
    approved: 0,
    rejected: 0,
    resized: 0,
    hardStops: 0,
    btcCuts: 0,
    btcBlocked: 0,
    fills: 0,
    ruleHits: { COPY_MIN_SIZE: 0, FOMO_HOLDER_GUARD: 0, POSITION_SIZING: 0, HARD_STOP: 0, BTC_DRAWDOWN_CUT: 0 },
    ledgerHeight: 0,
    ledgerHead: "genesis",
    ledgerValid: true,
  };
  private btcDrawdownPct = 0;
  private btcCutActive = false;
  private listeners = new Set<(v: EngineView) => void>();
  private unsubscribe: () => void;

  constructor(seed = 42, adapters?: Partial<Adapters>) {
    this.rng = createRng(seed ^ 0x9e3779b9);
    this.adapters = {
      market: adapters?.market ?? new MockMarketStream(seed),
      risk: adapters?.risk ?? new DefaultRiskEngine(),
      ledger: adapters?.ledger ?? new InMemoryExecutionLedger(),
      telemetry: adapters?.telemetry ?? new InMemoryTelemetrySink(),
    };
    this.agentStates = this.agents.map((a) => ({ id: a.id, name: a.name, role: a.role, status: "idle", message: "Booting…", signals: 0 }));
    this.unsubscribe = this.adapters.market.subscribe((s) => this.onTick(s));
    this.adapters.telemetry.emit({ level: "info", type: "engine.start", message: "Simulation started in DEMO mode. No live orders." });
  }

  subscribe(listener: (v: EngineView) => void): () => void {
    this.listeners.add(listener);
    listener(this.view());
    return () => {
      this.listeners.delete(listener);
    };
  }

  start(intervalMs = 600): void {
    this.adapters.market.start(intervalMs);
    this.notify();
  }

  stop(): void {
    this.adapters.market.stop();
    this.notify();
  }

  step(): void {
    this.adapters.market.step();
  }

  dispose(): void {
    this.stop();
    this.unsubscribe();
    this.listeners.clear();
  }

  private onTick(market: MarketSnapshot): void {
    const { risk, telemetry } = this.adapters;
    const t0 = Date.now();

    // 1. Portfolio-level rules first (hard stop, BTC cut) so exits use fresh prices.
    const pe = risk.evaluatePortfolio(market, this.portfolio);
    this.btcDrawdownPct = pe.btcDrawdownPct;
    if (pe.btcCutActive && !this.btcCutActive) {
      this.stats.btcCuts += 1;
      telemetry.metric("BtcCutTriggered", 1);
      telemetry.emit({
        level: "warn",
        type: "risk.btc_cut",
        message: `BTC drawdown ${(pe.btcDrawdownPct * 100).toFixed(2)}% → exposure cut 50%`,
      });
    }
    this.btcCutActive = pe.btcCutActive;
    this.recordDecisions(pe.decisions);
    for (const exit of pe.exits) this.executeExit(exit, market);

    // 2. Agents propose.
    const signals: TradeSignal[] = [];
    this.agents.forEach((agent, i) => {
      const out = agent.run({ market, portfolio: this.portfolio, stats: this.stats, rng: this.rng });
      const prev = this.agentStates[i];
      const emitted = out.signals ?? [];
      this.agentStates[i] = { ...prev, status: out.status, message: out.message, signals: prev.signals + emitted.length };
      signals.push(...emitted);
    });

    // 3. RiskEngine disposes; approved signals become paper fills.
    for (const sig of signals) {
      telemetry.metric("SignalsEmitted", 1);
      const ev = risk.evaluateEntry(sig, market, this.portfolio);
      this.recordDecisions(ev.decisions);
      if (ev.approved) this.executeEntry(sig, ev.notional, market);
    }

    telemetry.metric("TickLatencyMs", Date.now() - t0, "Milliseconds");
    this.notify();
  }

  private recordDecisions(ds: RiskDecision[]): void {
    const { telemetry } = this.adapters;
    for (const d of ds) {
      this.stats.ruleHits[d.rule] += 1;
      if (d.action === "reject") this.stats.rejected += 1;
      else if (d.action === "resize") {
        this.stats.resized += 1;
        this.stats.approved += 1;
      } else if (d.action === "approve") this.stats.approved += 1;
      else if (d.action === "close" && d.rule === "HARD_STOP") this.stats.hardStops += 1;
      if (d.action === "reject" && d.rule === "BTC_DRAWDOWN_CUT") this.stats.btcBlocked += 1;
      this.stats.lastDecision = `${d.rule} ${d.action.toUpperCase()} ${d.symbol}`;
      telemetry.metric(`Risk.${d.rule}.${d.action}`, 1);
      telemetry.emit({
        level: d.action === "reject" || d.action === "approve" || d.action === "resize" ? "info" : "warn",
        type: `risk.${d.action}`,
        message: `[${d.rule}] ${d.symbol}: ${d.detail}`,
      });
    }
    this.decisions = [...ds.slice().reverse(), ...this.decisions].slice(0, 80);
  }

  private executeEntry(sig: TradeSignal, notional: number, market: MarketSnapshot): void {
    const token = market.tokens.find((t) => t.symbol === sig.symbol);
    if (!token) return;
    const price = token.price * (1 + SLIPPAGE);
    const qty = notional / price;
    this.portfolio = {
      ...this.portfolio,
      cash: this.portfolio.cash - notional,
      positions: [
        ...this.portfolio.positions,
        { id: nextId("pos"), symbol: sig.symbol, qty, entryPrice: price, openedAt: market.ts, agentId: sig.agentId },
      ],
    };
    this.fill({
      id: nextId("ord"),
      ts: market.ts,
      agentId: sig.agentId,
      symbol: sig.symbol,
      side: "buy",
      qty,
      price,
      notional,
      reason: sig.reason,
    });
  }

  private executeExit(exit: ExitInstruction, market: MarketSnapshot): void {
    const pos = this.portfolio.positions.find((p) => p.id === exit.positionId);
    const token = market.tokens.find((t) => t.symbol === exit.symbol);
    if (!pos || !token) return;
    const price = token.price * (1 - SLIPPAGE);
    const qty = pos.qty * exit.fraction;
    const notional = qty * price;
    const pnl = (price - pos.entryPrice) * qty;
    const remaining = pos.qty - qty;
    const positions =
      remaining * price < 1
        ? this.portfolio.positions.filter((p) => p.id !== pos.id)
        : this.portfolio.positions.map((p) => (p.id === pos.id ? { ...p, qty: remaining } : p));
    this.portfolio = { cash: this.portfolio.cash + notional, realizedPnl: this.portfolio.realizedPnl + pnl, positions };
    this.fill({
      id: nextId("ord"),
      ts: market.ts,
      agentId: "GUARD",
      symbol: exit.symbol,
      side: "sell",
      qty,
      price,
      notional,
      reason: exit.detail,
      rule: exit.rule,
    });
  }

  private fill(order: Order): void {
    const { ledger, telemetry } = this.adapters;
    const entry = ledger.record(order);
    this.stats.fills += 1;
    this.stats.ledgerHeight = entry.seq;
    this.stats.ledgerHead = entry.hash;
    this.stats.ledgerValid = ledger.verify();
    this.stats.lastFill = `${order.side.toUpperCase()} ${order.symbol} $${Math.round(order.notional).toLocaleString("en-US")}`;
    telemetry.metric("Fills", 1);
    telemetry.emit({
      level: "info",
      type: "exec.fill",
      message: `PAPER ${this.stats.lastFill} @ ${order.price.toPrecision(4)} (#${entry.seq})`,
    });
  }

  view(): EngineView {
    const market = this.adapters.market.snapshot();
    const equity = portfolioEquity(market, this.portfolio);
    const exposure = portfolioExposure(market, this.portfolio);
    return {
      tick: market.tick,
      running: this.adapters.market.isRunning(),
      market,
      agents: this.agentStates,
      portfolio: this.portfolio,
      equity,
      exposure,
      exposurePct: equity > 0 ? exposure / equity : 0,
      btcDrawdownPct: this.btcDrawdownPct,
      btcCutActive: this.btcCutActive,
      decisions: this.decisions,
      ledger: this.adapters.ledger.entries().slice(-40).reverse(),
      telemetry: this.adapters.telemetry.recentEvents(40),
      stats: { ...this.stats, ruleHits: { ...this.stats.ruleHits } },
      adapterNames: {
        market: this.adapters.market.name,
        risk: "DefaultRiskEngine (5 rules)",
        ledger: this.adapters.ledger.name,
        telemetry: this.adapters.telemetry.name,
      },
    };
  }

  private notify(): void {
    const v = this.view();
    for (const l of this.listeners) l(v);
  }
}
