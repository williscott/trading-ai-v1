import type { Conviction, MarketSnapshot, PortfolioState, RiskRuleId, Token, TradeSignal } from "../types";
import { btcDrawdown, holderGrowth, type RiskConfig } from "../adapters/RiskEngine";
import { gaussian, nextId, pick, type Rng } from "./rng";

export type AgentStatus = "idle" | "scanning" | "signal" | "alert";

export interface AgentState {
  id: string;
  name: string;
  role: string;
  status: AgentStatus;
  message: string;
  signals: number;
}

export interface EngineStats {
  approved: number;
  rejected: number;
  resized: number;
  hardStops: number;
  btcCuts: number;
  /** Buy signals rejected because a BTC drawdown cut was active. */
  btcBlocked: number;
  fills: number;
  /** Cumulative risk decisions per rule (BTC cut counts per position reduced). */
  ruleHits: Record<RiskRuleId, number>;
  ledgerHeight: number;
  ledgerHead: string;
  ledgerValid: boolean;
  lastFill?: string;
  lastDecision?: string;
}

export interface AgentContext {
  market: MarketSnapshot;
  portfolio: PortfolioState;
  stats: EngineStats;
  rng: Rng;
  /** Live risk thresholds, so monitoring agents report against current limits. */
  riskConfig: RiskConfig;
}

export interface AgentOutput {
  status: AgentStatus;
  message: string;
  signals?: TradeSignal[];
}

export interface Agent {
  readonly id: string;
  readonly name: string;
  readonly role: string;
  run(ctx: AgentContext): AgentOutput;
}

const ret = (h: number[], n: number) => (h.length > n ? h[h.length - 1] / h[h.length - 1 - n] - 1 : 0);
const mean = (h: number[]) => h.reduce((a, b) => a + b, 0) / Math.max(1, h.length);
const pct = (n: number) => `${n >= 0 ? "+" : ""}${(n * 100).toFixed(1)}%`;

/** Base for agents that emit buy signals, with a per-symbol cooldown to avoid spamming. */
abstract class SignalAgent implements Agent {
  abstract readonly id: string;
  abstract readonly name: string;
  abstract readonly role: string;
  private lastSignal = new Map<string, number>();
  protected cooldownTicks = 25;

  protected canSignal(symbol: string, tick: number): boolean {
    const last = this.lastSignal.get(symbol);
    return last === undefined || tick - last >= this.cooldownTicks;
  }

  protected signal(
    ctx: AgentContext,
    token: Token,
    conviction: Conviction,
    source: TradeSignal["source"],
    reason: string,
    copySourceUsd?: number,
  ): TradeSignal {
    this.lastSignal.set(token.symbol, ctx.market.tick);
    return {
      id: nextId("sig"),
      ts: ctx.market.ts,
      agentId: this.id,
      symbol: token.symbol,
      side: "buy",
      conviction,
      source,
      reason,
      copySourceUsd,
    };
  }

  abstract run(ctx: AgentContext): AgentOutput;
}

class ScannerAgent implements Agent {
  readonly id = "SCOUT";
  readonly name = "Scout";
  readonly role = "Market scanner";
  run({ market }: AgentContext): AgentOutput {
    const movers = [...market.tokens].sort((a, b) => Math.abs(ret(b.priceHistory, 5)) - Math.abs(ret(a.priceHistory, 5)));
    const top = movers[0];
    return { status: "scanning", message: `Top 5-tick mover ${top.symbol} ${pct(ret(top.priceHistory, 5))}` };
  }
}

class WhaleCopyAgent extends SignalAgent {
  readonly id = "WHALE";
  readonly name = "Whale";
  readonly role = "Copy trader (tracked wallets)";
  protected cooldownTicks = 15;
  run(ctx: AgentContext): AgentOutput {
    if (ctx.rng() > 0.12) return { status: "scanning", message: "Watching 24 mock leader wallets" };
    const token = pick(ctx.rng, ctx.market.tokens);
    if (!this.canSignal(token.symbol, ctx.market.tick)) return { status: "idle", message: `Cooldown on ${token.symbol}` };
    // Leader trade sizes are heavy-tailed; a good share are dust (<$100) that rule 1 filters.
    const size = Math.round(Math.exp(3 + Math.abs(gaussian(ctx.rng)) * 2.2));
    const wallet = `0x${Math.floor(ctx.rng() * 0xffffff)
      .toString(16)
      .padStart(6, "0")}…`;
    const conviction: Conviction = size > 2_000 ? "high" : size > 500 ? "medium" : "low";
    const sig = this.signal(ctx, token, conviction, "copy", `Mirror ${wallet} buy of $${size}`, size);
    return { status: "signal", message: `Copy ${token.symbol}: leader bought $${size}`, signals: [sig] };
  }
}

class MomentumAgent extends SignalAgent {
  readonly id = "MOMO";
  readonly name = "Momo";
  readonly role = "Momentum";
  run(ctx: AgentContext): AgentOutput {
    for (const t of ctx.market.tokens) {
      const r = ret(t.priceHistory, 5);
      if (r > 0.06 && this.canSignal(t.symbol, ctx.market.tick)) {
        const conv: Conviction = r > 0.15 ? "high" : r > 0.1 ? "medium" : "low";
        return {
          status: "signal",
          message: `Breakout ${t.symbol} ${pct(r)}`,
          signals: [this.signal(ctx, t, conv, "momentum", `5-tick return ${pct(r)}`)],
        };
      }
    }
    return { status: "scanning", message: "No breakout > 6% in 5 ticks" };
  }
}

class MeanReversionAgent extends SignalAgent {
  readonly id = "REVERT";
  readonly name = "Revert";
  readonly role = "Mean reversion";
  run(ctx: AgentContext): AgentOutput {
    for (const t of ctx.market.tokens) {
      if (t.priceHistory.length < 20) continue;
      const dev = t.price / mean(t.priceHistory.slice(-20)) - 1;
      if (dev < -0.08 && this.canSignal(t.symbol, ctx.market.tick)) {
        return {
          status: "signal",
          message: `${t.symbol} ${pct(dev)} vs 20-tick mean`,
          signals: [this.signal(ctx, t, "low", "reversion", `Oversold ${pct(dev)}`)],
        };
      }
    }
    return { status: "scanning", message: "Nothing stretched > 8% below mean" };
  }
}

class SentimentAgent extends SignalAgent {
  readonly id = "PULSE";
  readonly name = "Pulse";
  readonly role = "Social sentiment (mock)";
  run(ctx: AgentContext): AgentOutput {
    const t = pick(ctx.rng, ctx.market.tokens);
    const score = Math.tanh(ret(t.priceHistory, 10) * 8 + gaussian(ctx.rng) * 0.4);
    if (score > 0.85 && this.canSignal(t.symbol, ctx.market.tick)) {
      return {
        status: "signal",
        message: `${t.symbol} sentiment ${score.toFixed(2)}`,
        signals: [this.signal(ctx, t, "medium", "sentiment", `Sentiment ${score.toFixed(2)}`)],
      };
    }
    return { status: "scanning", message: `${t.symbol} sentiment ${score.toFixed(2)}` };
  }
}

class HolderAnalystAgent implements Agent {
  readonly id = "HOLDR";
  readonly name = "Holdr";
  readonly role = "Holder flow analyst";
  run({ market, riskConfig }: AgentContext): AgentOutput {
    const { lookbackTicks, maxHolderGrowthPct } = riskConfig.fomo;
    const ranked = market.tokens.map((t) => ({ t, g: holderGrowth(t.holderHistory, lookbackTicks) })).sort((a, b) => b.g - a.g);
    const top = ranked[0];
    if (top.g >= maxHolderGrowthPct) {
      return { status: "alert", message: `FOMO: ${top.t.symbol} holders ${pct(top.g)} / ${lookbackTicks} ticks` };
    }
    return { status: "scanning", message: `Fastest holder growth ${top.t.symbol} ${pct(top.g)}` };
  }
}

class LiquidityAgent implements Agent {
  readonly id = "DEPTH";
  readonly name = "Depth";
  readonly role = "Liquidity / mcap cap";
  run({ market, riskConfig }: AgentContext): AgentOutput {
    const thin = [...market.tokens].sort((a, b) => a.marketCap - b.marketCap)[0];
    const cap = riskConfig.sizing.maxMcapPct;
    return {
      status: "scanning",
      message: `Thinnest ${thin.symbol}: ${+(cap * 100).toFixed(2)}% cap = $${Math.round(thin.marketCap * cap).toLocaleString("en-US")}`,
    };
  }
}

class ArbitrageAgent extends SignalAgent {
  readonly id = "ARB";
  readonly name = "Arb";
  readonly role = "Cross-venue spread (mock)";
  protected cooldownTicks = 40;
  run(ctx: AgentContext): AgentOutput {
    const t = pick(ctx.rng, ctx.market.tokens);
    const spreadBps = Math.abs(gaussian(ctx.rng)) * 40;
    if (spreadBps > 95 && this.canSignal(t.symbol, ctx.market.tick)) {
      return {
        status: "signal",
        message: `${t.symbol} spread ${spreadBps.toFixed(0)} bps`,
        signals: [this.signal(ctx, t, "low", "arbitrage", `Venue spread ${spreadBps.toFixed(0)} bps`)],
      };
    }
    return { status: "scanning", message: `${t.symbol} spread ${spreadBps.toFixed(0)} bps` };
  }
}

class MacroAgent implements Agent {
  readonly id = "MACRO";
  readonly name = "Macro";
  readonly role = "BTC sentinel";
  run({ market, riskConfig }: AgentContext): AgentOutput {
    const { windowTicks, dropPct } = riskConfig.btcCut;
    const dd = btcDrawdown(market.btc.history, windowTicks);
    const msg = `BTC $${Math.round(market.btc.price).toLocaleString("en-US")} · ${(dd * 100).toFixed(2)}% off ${windowTicks}-tick high`;
    return { status: dd >= dropPct ? "alert" : dd >= dropPct * (2 / 3) ? "signal" : "scanning", message: msg };
  }
}

class RiskOfficerAgent implements Agent {
  readonly id = "GUARD";
  readonly name = "Guard";
  readonly role = "Risk officer";
  run({ stats }: AgentContext): AgentOutput {
    return {
      status: /^(HARD_STOP|BTC_DRAWDOWN_CUT)/.test(stats.lastDecision ?? "") ? "alert" : "scanning",
      message: stats.lastDecision ?? `${stats.approved} approved · ${stats.rejected} rejected`,
    };
  }
}

class ExecutionAgent implements Agent {
  readonly id = "EXEC";
  readonly name = "Exec";
  readonly role = "Paper execution";
  run({ stats }: AgentContext): AgentOutput {
    return { status: stats.fills ? "signal" : "idle", message: stats.lastFill ?? "No fills yet" };
  }
}

class AuditAgent implements Agent {
  readonly id = "AUDIT";
  readonly name = "Audit";
  readonly role = "Ledger auditor";
  run({ stats }: AgentContext): AgentOutput {
    return {
      status: stats.ledgerValid ? "scanning" : "alert",
      message: `Height ${stats.ledgerHeight} · head ${stats.ledgerHead} · chain ${stats.ledgerValid ? "OK" : "BROKEN"}`,
    };
  }
}

export function createAgents(): Agent[] {
  return [
    new ScannerAgent(),
    new WhaleCopyAgent(),
    new MomentumAgent(),
    new MeanReversionAgent(),
    new SentimentAgent(),
    new HolderAnalystAgent(),
    new LiquidityAgent(),
    new ArbitrageAgent(),
    new MacroAgent(),
    new RiskOfficerAgent(),
    new ExecutionAgent(),
    new AuditAgent(),
  ];
}
