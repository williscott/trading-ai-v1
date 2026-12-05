import type { LedgerEntry, RiskCheck, RiskRuleId } from "@/lib/types";
import Modal from "./Modal";

const RULE_NAMES: Record<RiskRuleId, string> = {
  COPY_MIN_SIZE: "Copy trade minimum",
  FOMO_HOLDER_GUARD: "FOMO holder guard",
  POSITION_SIZING: "Tiered sizing + mcap cap",
  HARD_STOP: "Hard stop",
  BTC_DRAWDOWN_CUT: "BTC drawdown cut",
};

const SOURCE_NAMES: Record<string, string> = {
  copy: "copying a tracked wallet",
  momentum: "a momentum breakout",
  reversion: "a mean-reversion dip",
  sentiment: "strong social sentiment",
  arbitrage: "a cross-venue price gap",
};

const usd = (n: number, d = 2) =>
  `${n < 0 ? "-" : ""}$${Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d })}`;
const px = (n: number) => (n >= 100 ? n.toFixed(2) : n >= 1 ? n.toFixed(4) : n.toPrecision(4));
const qty = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: 4 });

/** Plain-English explanation of one ledger entry. */
export default function ExplainModal({ entry, chainValid, onClose }: { entry: LedgerEntry; chainValid: boolean; onClose: () => void }) {
  const o = entry.order;
  const c = o.context;
  const isBuy = o.side === "buy";

  let summary: string;
  if (isBuy) {
    const why = c?.source ? (SOURCE_NAMES[c.source] ?? c.source) : "a signal";
    summary = `Agent ${o.agentId} wanted to buy ${o.symbol} because of ${why}${c?.conviction ? ` (${c.conviction} conviction)` : ""}. The risk engine checked every rule below, then bought ${usd(o.notional)} of paper ${o.symbol}.`;
  } else {
    const share =
      c?.fraction !== undefined
        ? c.fraction >= 1
          ? "the whole position"
          : `${Math.round(c.fraction * 100)}% of the position`
        : "part of the position";
    summary = `The risk engine forced a sale of ${share} in ${o.symbol} because the ${o.rule ? RULE_NAMES[o.rule] : "risk"} rule triggered. No agent asked for this sale.`;
  }

  return (
    <Modal title={`Trade #${entry.seq} · ${o.side.toUpperCase()} ${o.symbol}`} onClose={onClose}>
      <p className="explain-summary">{summary}</p>

      <h3>{isBuy ? "Signal" : "Reason"}</h3>
      <p>{o.reason}</p>

      <h3>Risk checks</h3>
      {c?.checks?.length ? (
        <ul className="checks">
          {c.checks.map((ch, i) => (
            <li key={i}>
              <span className={`check ${checkClass(ch, isBuy)}`}>{checkLabel(ch, isBuy)}</span>
              <strong>{RULE_NAMES[ch.rule]}</strong> <span className="muted">{ch.detail}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted">No check details recorded for this trade.</p>
      )}

      <h3>Fill (simulated)</h3>
      <dl className="facts">
        <dt>Quantity</dt>
        <dd>
          {qty(o.qty)} {o.symbol}
        </dd>
        <dt>Fill price</dt>
        <dd>
          {px(o.price)}
          {c ? (
            <span className="muted">
              {" "}
              (market {px(c.marketPrice)} {isBuy ? "+" : "−"} {(c.slippagePct * 100).toFixed(1)}% simulated slippage)
            </span>
          ) : null}
        </dd>
        <dt>Notional</dt>
        <dd>{usd(o.notional)}</dd>
        {!isBuy && c?.entryPrice !== undefined && (
          <>
            <dt>Entry price</dt>
            <dd>
              {px(c.entryPrice)} <span className="muted">({((o.price / c.entryPrice - 1) * 100).toFixed(1)}% since entry)</span>
            </dd>
          </>
        )}
        {!isBuy && c?.realizedPnl !== undefined && (
          <>
            <dt>Realized P&amp;L</dt>
            <dd className={c.realizedPnl >= 0 ? "up" : "down"}>{usd(c.realizedPnl)}</dd>
          </>
        )}
        <dt>Time</dt>
        <dd>{new Date(o.ts).toLocaleString("en-US", { hour12: false })}</dd>
      </dl>

      <h3>Ledger record</h3>
      <dl className="facts">
        <dt>Sequence</dt>
        <dd>#{entry.seq}</dd>
        <dt>Hash</dt>
        <dd>{entry.hash}</dd>
        <dt>Previous hash</dt>
        <dd>{entry.prevHash}</dd>
        <dt>Chain</dt>
        <dd className={chainValid ? "up" : "down"}>{chainValid ? "verified, no entries altered" : "BROKEN, an entry was altered"}</dd>
      </dl>
      <p className="muted small">Paper trade in simulated demo mode. No real order was sent.</p>
    </Modal>
  );
}

function checkLabel(ch: RiskCheck, isBuy: boolean): string {
  if (!isBuy) return "TRIGGERED";
  return { pass: "PASS", fail: "FAIL", capped: "CAPPED", "n/a": "N/A" }[ch.outcome];
}

function checkClass(ch: RiskCheck, isBuy: boolean): string {
  if (!isBuy) return "fail";
  return ch.outcome === "n/a" ? "na" : ch.outcome;
}
