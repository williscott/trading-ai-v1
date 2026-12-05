import type { AssetClass, Conviction, Instrument, MarketSnapshot, PortfolioState, RiskRuleId, TradeSignal } from "../types";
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
const std = (h: number[]) => {
  const m = mean(h);
  return Math.sqrt(mean(h.map((x) => (x - m) ** 2)));
};
const pct = (n: number) => `${n >= 0 ? "+" : ""}${(n * 100).toFixed(1)}%`;

/** Std-dev of 1-tick returns over the last `n` ticks; NaN until there is enough history. */
function realizedVol(h: number[], n = 30): number {
  const rets: number[] = [];
  for (let i = Math.max(1, h.length - n); i < h.length; i++) rets.push(h[i] / h[i - 1] - 1);
  return rets.length >= 10 ? std(rets) : NaN;
}

/**
 * How unusual the last `n`-tick move is for this instrument, in standard deviations.
 * Lets one threshold work for a meme coin and for EUR/USD alike.
 */
function moveZ(t: Instrument, n: number): number {
  const v = realizedVol(t.priceHistory);
  return Number.isFinite(v) && v > 0 ? ret(t.priceHistory, n) / (v * Math.sqrt(n)) : 0;
}

/** Visit instruments starting at a random offset so early symbols aren't always favoured. */
function rotated(items: Instrument[], rng: Rng): Instrument[] {
  const k = Math.floor(rng() * items.length);
  return [...items.slice(k), ...items.slice(0, k)];
}

const CLASS_LABEL: Record<AssetClass, string> = { crypto: "crypto", stock: "stock", future: "future", forex: "FX" };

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
    inst: Instrument,
    conviction: Conviction,
    source: TradeSignal["source"],
    reason: string,
    copySourceUsd?: number,
  ): TradeSignal {
    this.lastSignal.set(inst.symbol, ctx.market.tick);
    return {
      id: nextId("sig"),
      ts: ctx.market.ts,
      agentId: this.id,
      symbol: inst.symbol,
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
  readonly role = "Market scanner (all classes)";
  run({ market }: AgentContext): AgentOutput {
    const top = [...market.instruments].sort((a, b) => Math.abs(moveZ(b, 5)) - Math.abs(moveZ(a, 5)))[0];
    const z = moveZ(top, 5);
    return {
      status: "scanning",
      message: `Most unusual: ${top.symbol} (${CLASS_LABEL[top.assetClass]}) ${pct(ret(top.priceHistory, 5))}, ${Math.abs(z).toFixed(1)}σ`,
    };
  }
}

class WhaleCopyAgent extends SignalAgent {
  readonly id = "WHALE";
  readonly name = "Whale";
  readonly role = "Copy trader (crypto wallets)";
  protected cooldownTicks = 15;
  run(ctx: AgentContext): AgentOutput {
    if (ctx.rng() > 0.12) return { status: "scanning", message: "Watching 24 mock leader wallets" };
    const token = pick(
      ctx.rng,
      ctx.market.instruments.filter((t) => t.assetClass === "crypto"),
    );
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
  readonly role = "Momentum (all classes)";
  run(ctx: AgentContext): AgentOutput {
    for (const t of rotated(ctx.market.instruments, ctx.rng)) {
      const z = moveZ(t, 5);
      if (z > 3 && this.canSignal(t.symbol, ctx.market.tick)) {
        const conv: Conviction = z > 5 ? "high" : z > 4 ? "medium" : "low";
        const r = ret(t.priceHistory, 5);
        return {
          status: "signal",
          message: `Breakout ${t.symbol} ${pct(r)} (${z.toFixed(1)}σ)`,
          signals: [this.signal(ctx, t, conv, "momentum", `5-tick move ${pct(r)}, ${z.toFixed(1)}σ for this ${CLASS_LABEL[t.assetClass]}`)],
        };
      }
    }
    return { status: "scanning", message: "No breakout above 3σ" };
  }
}

class MeanReversionAgent extends SignalAgent {
  readonly id = "REVERT";
  readonly name = "Revert";
  readonly role = "Mean reversion (all classes)";
  run(ctx: AgentContext): AgentOutput {
    for (const t of rotated(ctx.market.instruments, ctx.rng)) {
      if (t.priceHistory.length < 20) continue;
      const window = t.priceHistory.slice(-20);
      const sd = std(window);
      if (sd <= 0) continue;
      const z = (t.price - mean(window)) / sd;
      if (z < -2.3 && this.canSignal(t.symbol, ctx.market.tick)) {
        const dev = t.price / mean(window) - 1;
        return {
          status: "signal",
          message: `${t.symbol} ${pct(dev)} vs 20-tick mean`,
          signals: [this.signal(ctx, t, "low", "reversion", `Oversold ${pct(dev)} (${z.toFixed(1)}σ below 20-tick mean)`)],
        };
      }
    }
    return { status: "scanning", message: "Nothing stretched 2.3σ below its mean" };
  }
}

class SentimentAgent extends SignalAgent {
  readonly id = "PULSE";
  readonly name = "Pulse";
  readonly role = "Social sentiment (crypto + stocks)";
  run(ctx: AgentContext): AgentOutput {
    const t = pick(
      ctx.rng,
      ctx.market.instruments.filter((i) => i.assetClass === "crypto" || i.assetClass === "stock"),
    );
    const score = Math.tanh(moveZ(t, 10) * 0.6 + gaussian(ctx.rng) * 0.4);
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
  readonly role = "Holder flow analyst (crypto)";
  run({ market, riskConfig }: AgentContext): AgentOutput {
    const { lookbackTicks, maxHolderGrowthPct } = riskConfig.fomo;
    const ranked = market.instruments
      .filter((t) => t.holderHistory)
      .map((t) => ({ t, g: holderGrowth(t.holderHistory!, lookbackTicks) }))
      .sort((a, b) => b.g - a.g);
    const top = ranked[0];
    if (!top) return { status: "idle", message: "No holder data" };
    if (top.g >= maxHolderGrowthPct) {
      return { status: "alert", message: `FOMO: ${top.t.symbol} holders ${pct(top.g)} / ${lookbackTicks} ticks` };
    }
    return { status: "scanning", message: `Fastest holder growth ${top.t.symbol} ${pct(top.g)}` };
  }
}

class LiquidityAgent implements Agent {
  readonly id = "DEPTH";
  readonly name = "Depth";
  readonly role = "Liquidity / contract size";
  run({ market, riskConfig, portfolio }: AgentContext): AgentOutput {
    // Alternate between the thinnest crypto mcap cap and the largest contract size.
    if (market.tick % 2 === 0) {
      const thin = market.instruments.filter((t) => t.marketCap !== undefined).sort((a, b) => a.marketCap! - b.marketCap!)[0];
      const cap = riskConfig.sizing.maxMcapPct;
      return {
        status: "scanning",
        message: `Thinnest ${thin.symbol}: ${+(cap * 100).toFixed(2)}% cap = $${Math.round(thin.marketCap! * cap).toLocaleString("en-US")}`,
      };
    }
    const big = market.instruments
      .filter((t) => t.assetClass === "future")
      .map((t) => ({ t, v: t.price * t.multiplier }))
      .sort((a, b) => b.v - a.v)[0];
    const tooBig = big.v > portfolio.cash; // cash is what new entries can use
    return {
      status: tooBig ? "signal" : "scanning",
      message: `1 ${big.t.symbol} = $${Math.round(big.v).toLocaleString("en-US")}${tooBig ? " · too big, use micro" : ""}`,
    };
  }
}

class ArbitrageAgent extends SignalAgent {
  readonly id = "ARB";
  readonly name = "Arb";
  readonly role = "Cross-venue spread (mock)";
  protected cooldownTicks = 40;
  run(ctx: AgentContext): AgentOutput {
    const t = pick(ctx.rng, ctx.market.instruments);
    // Typical venue spreads differ a lot by class.
    const scale = t.assetClass === "crypto" ? 40 : t.assetClass === "stock" ? 6 : t.assetClass === "future" ? 3 : 1.5;
    const spreadBps = Math.abs(gaussian(ctx.rng)) * scale;
    if (spreadBps > scale * 2.4 && this.canSignal(t.symbol, ctx.market.tick)) {
      return {
        status: "signal",
        message: `${t.symbol} spread ${spreadBps.toFixed(1)} bps`,
        signals: [this.signal(ctx, t, "low", "arbitrage", `Venue spread ${spreadBps.toFixed(1)} bps`)],
      };
    }
    return { status: "scanning", message: `${t.symbol} spread ${spreadBps.toFixed(1)} bps` };
  }
}

/**
 * Watches BTC for the drawdown rule, and trades trends in index / commodity
 * futures. Strong trends get medium or high conviction, which is what lets
 * micro contracts fit the 8% / 40% tiers while standard contracts stay too big.
 */
class MacroAgent extends SignalAgent {
  readonly id = "MACRO";
  readonly name = "Macro";
  readonly role = "BTC sentinel + futures trend";
  protected cooldownTicks = 30;
  run(ctx: AgentContext): AgentOutput {
    const { market, riskConfig } = ctx;
    const { windowTicks, dropPct } = riskConfig.btcCut;
    const dd = btcDrawdown(market.btc.history, windowTicks);
    const btcMsg = `BTC $${Math.round(market.btc.price).toLocaleString("en-US")} · ${(dd * 100).toFixed(2)}% off ${windowTicks}-tick high`;
    if (dd >= dropPct) return { status: "alert", message: btcMsg };

    const futures = market.instruments.filter((t) => t.assetClass === "future" && !t.cryptoLinked);
    for (const t of rotated(futures, ctx.rng)) {
      const z = moveZ(t, 20);
      if (z > 2.2 && this.canSignal(t.symbol, market.tick)) {
        const conv: Conviction = z > 3.2 ? "high" : "medium";
        const r = ret(t.priceHistory, 20);
        return {
          status: "signal",
          message: `Trend ${t.symbol} ${pct(r)} / 20 ticks (${z.toFixed(1)}σ)`,
          signals: [this.signal(ctx, t, conv, "momentum", `20-tick futures trend ${pct(r)}, ${z.toFixed(1)}σ`)],
        };
      }
    }
    return { status: dd >= dropPct * (2 / 3) ? "signal" : "scanning", message: btcMsg };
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
