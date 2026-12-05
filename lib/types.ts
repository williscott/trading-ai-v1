// Shared domain types for the simulated trading terminal.
// Everything here is plain data so it can cross a network boundary unchanged
// (e.g. Kinesis record, DynamoDB item, EventBridge detail) in a real deployment.

export type Side = "buy" | "sell";
export type Conviction = "low" | "medium" | "high";
export type SignalSource = "copy" | "momentum" | "reversion" | "sentiment" | "arbitrage";

export type AssetClass = "crypto" | "stock" | "future" | "forex";

/** Human label for the product type, e.g. "Micro future". */
export type ProductType = "Crypto token" | "Stock" | "Future" | "Micro future" | "Nano future" | "Forex pair";

/**
 * Any tradable instrument. Position value = qty × price × multiplier.
 * Crypto-only fields (supply, marketCap, holders) are absent for other classes.
 */
export interface Instrument {
  symbol: string;
  name: string;
  assetClass: AssetClass;
  product: ProductType;
  price: number;
  /** Most recent last. Bounded length. */
  priceHistory: number[];
  /** USD value of one unit of qty per 1.0 of price (futures: $ per point; others: 1). */
  multiplier: number;
  /** Smallest tradable qty step. 0 = fractional (crypto); 1 = whole shares/contracts; 1000 = forex micro lot. */
  lotStep: number;
  /** Price decimals for display. */
  decimals: number;
  /** True when the BTC drawdown rule should cover it (crypto tokens and Bitcoin futures). */
  cryptoLinked: boolean;
  supply?: number;
  marketCap?: number;
  holders?: number;
  /** Most recent last. Bounded length. Crypto only. */
  holderHistory?: number[];
}

export interface MarketSnapshot {
  tick: number;
  ts: number;
  btc: { price: number; history: number[] };
  instruments: Instrument[];
}

export interface TradeSignal {
  id: string;
  ts: number;
  agentId: string;
  symbol: string;
  side: "buy";
  conviction: Conviction;
  source: SignalSource;
  /** For copy trades: USD size of the leader wallet's trade being mirrored. */
  copySourceUsd?: number;
  reason: string;
}

export interface Position {
  id: string;
  symbol: string;
  qty: number;
  entryPrice: number;
  openedAt: number;
  /** Market tick when opened, used by the strategy's time exit. */
  openedTick: number;
  agentId: string;
}

export interface PortfolioState {
  cash: number;
  realizedPnl: number;
  positions: Position[];
}

export type RiskRuleId = "COPY_MIN_SIZE" | "FOMO_HOLDER_GUARD" | "POSITION_SIZING" | "HARD_STOP" | "BTC_DRAWDOWN_CUT";

export type RiskAction = "approve" | "reject" | "resize" | "close" | "reduce";

export interface RiskDecision {
  id: string;
  ts: number;
  rule: RiskRuleId;
  action: RiskAction;
  symbol: string;
  detail: string;
  signalId?: string;
  positionId?: string;
}

/** Result of one rule for one signal, kept so every fill can be explained later. */
export interface RiskCheck {
  rule: RiskRuleId;
  outcome: "pass" | "fail" | "capped" | "n/a";
  detail: string;
}

export interface EntryEvaluation {
  approved: boolean;
  /** Final USD notional after sizing and caps. 0 when rejected. */
  notional: number;
  /** Quantity to buy (whole lots for lot-based products). 0 when rejected. */
  qty: number;
  decisions: RiskDecision[];
  /** Every rule evaluated, in order, up to and including any failing rule. */
  checks: RiskCheck[];
}

export interface ExitInstruction {
  positionId: string;
  symbol: string;
  /** Fraction of the current position quantity to sell, 0..1. */
  fraction: number;
  /** Risk rule that forced the exit. Absent for strategy exits (e.g. time exit). */
  rule?: RiskRuleId;
  detail: string;
}

export interface PortfolioEvaluation {
  exits: ExitInstruction[];
  decisions: RiskDecision[];
  btcDrawdownPct: number;
  btcCutActive: boolean;
}

export interface Order {
  id: string;
  ts: number;
  agentId: string;
  symbol: string;
  side: Side;
  qty: number;
  price: number;
  notional: number;
  reason: string;
  rule?: RiskRuleId;
  /** Why this order happened, for the "explain this trade" view. */
  context?: OrderContext;
}

export interface OrderContext {
  conviction?: Conviction;
  source?: SignalSource;
  copySourceUsd?: number;
  /** Market price before simulated slippage. */
  marketPrice: number;
  slippagePct: number;
  checks: RiskCheck[];
  /** Sells only. */
  entryPrice?: number;
  fraction?: number;
  realizedPnl?: number;
}

export interface LedgerEntry {
  seq: number;
  ts: number;
  order: Order;
  prevHash: string;
  hash: string;
}

export type TelemetryLevel = "info" | "warn" | "error";

export interface TelemetryEvent {
  ts: number;
  level: TelemetryLevel;
  type: string;
  message: string;
  data?: Record<string, unknown>;
}

export interface Metric {
  ts: number;
  name: string;
  value: number;
  unit: "Count" | "None" | "Percent" | "Milliseconds";
}
