// Shared domain types for the simulated trading terminal.
// Everything here is plain data so it can cross a network boundary unchanged
// (e.g. Kinesis record, DynamoDB item, EventBridge detail) in a real deployment.

export type Side = "buy" | "sell";
export type Conviction = "low" | "medium" | "high";
export type SignalSource = "copy" | "momentum" | "reversion" | "sentiment" | "arbitrage";

export interface Token {
  symbol: string;
  name: string;
  price: number;
  supply: number;
  marketCap: number;
  holders: number;
  /** Most recent last. Bounded length. */
  priceHistory: number[];
  /** Most recent last. Bounded length. */
  holderHistory: number[];
}

export interface MarketSnapshot {
  tick: number;
  ts: number;
  btc: { price: number; history: number[] };
  tokens: Token[];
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
  decisions: RiskDecision[];
  /** Every rule evaluated, in order, up to and including any failing rule. */
  checks: RiskCheck[];
}

export interface ExitInstruction {
  positionId: string;
  symbol: string;
  /** Fraction of the current position quantity to sell, 0..1. */
  fraction: number;
  rule: RiskRuleId;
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
