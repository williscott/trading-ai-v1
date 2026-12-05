"use client";

import { useCallback, useEffect, useRef, useState, type ChangeEvent, type ReactNode } from "react";
import { SimulationEngine, STARTING_CASH, type EngineView } from "@/lib/sim/engine";
import { DefaultRiskEngine, RISK_CONFIG, type RiskConfig } from "@/lib/adapters/RiskEngine";
import type { LedgerEntry, RiskRuleId } from "@/lib/types";
import EquityChart from "./EquityChart";
import ExplainModal from "./ExplainModal";
import SettingsModal from "./SettingsModal";

const SPEEDS: Record<string, number> = { "1x": 600, "2x": 300, "4x": 150 };

const usd = (n: number, digits = 0) =>
  `${n < 0 ? "-" : ""}$${Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
const pct = (n: number, digits = 1) => `${n >= 0 ? "+" : ""}${(n * 100).toFixed(digits)}%`;
const px = (n: number) => (n >= 100 ? n.toFixed(2) : n >= 1 ? n.toFixed(3) : n.toPrecision(3));
const time = (ts: number) => new Date(ts).toLocaleTimeString("en-US", { hour12: false });
/** Fraction -> percent number without float noise (0.07 -> 7). */
const p100 = (n: number) => +(n * 100).toFixed(2);
const cls = (n: number) => (n > 0 ? "up" : n < 0 ? "down" : "muted");

const rulesFor = (cfg: RiskConfig): { id: RiskRuleId; name: string; desc: string }[] => [
  {
    id: "COPY_MIN_SIZE",
    name: "1 · Copy trade minimum",
    desc: `Ignore copy trades unless the leader's trade is ≥ ${usd(cfg.copyMinUsd)}.`,
  },
  {
    id: "FOMO_HOLDER_GUARD",
    name: "2 · FOMO holder guard",
    desc: `Block entries when holders grew ≥ ${p100(cfg.fomo.maxHolderGrowthPct)}% within ${cfg.fomo.lookbackTicks} ticks.`,
  },
  {
    id: "POSITION_SIZING",
    name: "3 · Tiered sizing + mcap cap",
    desc: `Low/medium/high conviction = ${p100(cfg.sizing.low)}/${p100(cfg.sizing.medium)}/${p100(cfg.sizing.high)}% of equity, capped at ${p100(cfg.sizing.maxMcapPct)}% of token market cap.`,
  },
  { id: "HARD_STOP", name: "4 · Hard stop", desc: `Close any position at ${p100(cfg.hardStopPct)}% from entry.` },
  {
    id: "BTC_DRAWDOWN_CUT",
    name: "5 · BTC drawdown cut",
    desc: `Cut all exposure ${p100(cfg.btcCut.reduceFraction)}% when BTC drops ${p100(cfg.btcCut.dropPct)}% from its ${cfg.btcCut.windowTicks}-tick high, and pause new buys until it recovers.`,
  },
];

export default function Terminal() {
  const engineRef = useRef<SimulationEngine | null>(null);
  const [view, setView] = useState<EngineView | null>(null);
  const [speed, setSpeed] = useState("1x");
  const [seed, setSeed] = useState(42);
  const [showSettings, setShowSettings] = useState(false);
  const [explain, setExplain] = useState<LedgerEntry | null>(null);
  // Custom risk settings survive Reset, so the new run uses them too.
  const riskConfigRef = useRef<RiskConfig>(RISK_CONFIG);

  useEffect(() => {
    const engine = new SimulationEngine(seed, { risk: new DefaultRiskEngine(riskConfigRef.current) });
    engineRef.current = engine;
    const unsub = engine.subscribe(setView);
    engine.start(SPEEDS[speed]);
    return () => {
      unsub();
      engine.dispose();
    };
    // Speed changes are applied without rebuilding the engine (see below).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seed]);

  const applySettings = useCallback((c: RiskConfig) => {
    const errors = engineRef.current?.setRiskConfig(c) ?? ["Simulation not running"];
    if (errors.length === 0) riskConfigRef.current = c;
    return errors;
  }, []);
  const closeSettings = useCallback(() => setShowSettings(false), []);
  const closeExplain = useCallback(() => setExplain(null), []);

  const changeSpeed = (s: string) => {
    setSpeed(s);
    const e = engineRef.current;
    if (e && view?.running) e.start(SPEEDS[s]);
  };

  if (!view) {
    return (
      <main className="term">
        <Header view={null} />
      </main>
    );
  }

  const engine = engineRef.current;
  const pnl = view.equity - STARTING_CASH;
  const prices = new Map(view.market.tokens.map((t) => [t.symbol, t.price]));
  const cfg = view.riskConfig;
  const RULES = rulesFor(cfg);

  return (
    <main className="term">
      <Header view={view}>
        <div className="controls">
          <button onClick={() => (view.running ? engine?.stop() : engine?.start(SPEEDS[speed]))}>
            {view.running ? "Pause" : "Resume"}
          </button>
          <button onClick={() => engine?.step()} disabled={view.running}>
            Step
          </button>
          <select value={speed} onChange={(e: ChangeEvent<HTMLSelectElement>) => changeSpeed(e.target.value)} aria-label="Speed">
            {Object.keys(SPEEDS).map((s) => (
              <option key={s}>{s}</option>
            ))}
          </select>
          <button onClick={() => setSeed((s) => s + 1)}>Reset</button>
          <button onClick={() => setShowSettings(true)}>Settings</button>
        </div>
        <div className="kpis">
          <Kpi label="Tick" value={String(view.tick)} />
          <Kpi label="BTC" value={usd(view.market.btc.price)} />
          <Kpi
            label="BTC drawdown"
            value={`-${(view.btcDrawdownPct * 100).toFixed(2)}%`}
            className={
              view.btcDrawdownPct >= cfg.btcCut.dropPct ? "down" : view.btcDrawdownPct >= cfg.btcCut.dropPct * (2 / 3) ? "warn" : ""
            }
          />
          <Kpi label="Equity" value={usd(view.equity)} />
          <Kpi label="P&L" value={`${usd(pnl)} (${pct(pnl / STARTING_CASH)})`} className={cls(pnl)} />
          <Kpi label="Cash" value={usd(view.portfolio.cash)} />
          <Kpi label="Exposure" value={`${usd(view.exposure)} · ${(view.exposurePct * 100).toFixed(0)}%`} />
        </div>
      </Header>

      {view.btcCutActive && (
        <div className="banner">
          BTC DRAWDOWN CUT ACTIVE: exposure was cut {p100(cfg.btcCut.reduceFraction)}% and new buys are paused until BTC is back within{" "}
          {p100(cfg.btcCut.rearmPct)}% of its high.
        </div>
      )}

      <div className="grid">
        <section className="panel span-12">
          <h2>
            <span>Equity / P&amp;L</span>
            <span>
              last {view.equityHistory.length} ticks · {usd(pnl)} ({pct(pnl / STARTING_CASH)})
            </span>
          </h2>
          <div className="body">
            <EquityChart points={view.equityHistory} cutTicks={view.btcCutTicks} start={STARTING_CASH} />
          </div>
        </section>

        <section className="panel span-12">
          <h2>
            <span>Agents (12)</span>
            <span>agents propose · risk engine decides</span>
          </h2>
          <div className="body agents">
            {view.agents.map((a) => (
              <div key={a.id} className={`agent ${a.status}`}>
                <div className="top">
                  <span className="id">
                    <span className={`dot ${a.status}`} />
                    {a.id}
                  </span>
                  <span className="muted">{a.signals ? `${a.signals} sig` : a.status}</span>
                </div>
                <div className="role">{a.role}</div>
                <div className="msg" title={a.message}>
                  {a.message}
                </div>
              </div>
            ))}
          </div>
        </section>

        <section className="panel span-7">
          <h2>
            <span>Market (mock)</span>
            <span>{view.market.tokens.length} tokens</span>
          </h2>
          <div className="body">
            <table>
              <thead>
                <tr>
                  <th>Token</th>
                  <th>Price</th>
                  <th>5t</th>
                  <th>Trend</th>
                  <th>Mcap</th>
                  <th>{p100(cfg.sizing.maxMcapPct)}% cap</th>
                  <th>Holders</th>
                  <th>Δ holders {cfg.fomo.lookbackTicks}t</th>
                </tr>
              </thead>
              <tbody>
                {view.market.tokens.map((t) => {
                  const h = t.priceHistory;
                  const r5 = h.length > 5 ? h[h.length - 1] / h[h.length - 6] - 1 : 0;
                  const hh = t.holderHistory;
                  const hg = hh.length > 1 ? hh[hh.length - 1] / hh[Math.max(0, hh.length - 1 - cfg.fomo.lookbackTicks)] - 1 : 0;
                  return (
                    <tr key={t.symbol}>
                      <td>
                        <strong>{t.symbol}</strong> <span className="muted">{t.name}</span>
                      </td>
                      <td>{px(t.price)}</td>
                      <td className={cls(r5)}>{pct(r5)}</td>
                      <td>
                        <Spark data={h} />
                      </td>
                      <td>{usd(t.marketCap)}</td>
                      <td className="muted">{usd(t.marketCap * cfg.sizing.maxMcapPct)}</td>
                      <td>{t.holders.toLocaleString("en-US")}</td>
                      <td className={hg >= cfg.fomo.maxHolderGrowthPct ? "down" : "muted"}>
                        {pct(hg)}
                        {hg >= cfg.fomo.maxHolderGrowthPct ? " FOMO" : ""}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>

        <section className="panel span-5">
          <h2>
            <span>Risk rules</span>
            <span>
              {view.stats.approved} ok · {view.stats.rejected} rejected
            </span>
          </h2>
          <div className="body rules">
            {RULES.map((r) => (
              <div key={r.id} className="rule">
                <span className="name">{r.name}</span>
                <span className="muted">{ruleHitLabel(view, r.id)}</span>
                <span className="desc">{r.desc}</span>
              </div>
            ))}
          </div>
        </section>

        <section className="panel span-7">
          <h2>
            <span>Open positions (paper)</span>
            <span>realized {usd(view.portfolio.realizedPnl)}</span>
          </h2>
          <div className="body scroll-260">
            {view.portfolio.positions.length === 0 ? (
              <span className="muted">No open positions.</span>
            ) : (
              <table>
                <thead>
                  <tr>
                    <th>Token</th>
                    <th>Agent</th>
                    <th>Qty</th>
                    <th>Entry</th>
                    <th>Mark</th>
                    <th>Value</th>
                    <th>P&L</th>
                    <th>To stop</th>
                  </tr>
                </thead>
                <tbody>
                  {[...view.portfolio.positions].reverse().map((p) => {
                    const mark = prices.get(p.symbol) ?? p.entryPrice;
                    const r = mark / p.entryPrice - 1;
                    return (
                      <tr key={p.id}>
                        <td>{p.symbol}</td>
                        <td className="muted">{p.agentId}</td>
                        <td>{p.qty.toLocaleString("en-US", { maximumFractionDigits: 2 })}</td>
                        <td>{px(p.entryPrice)}</td>
                        <td>{px(mark)}</td>
                        <td>{usd(p.qty * mark)}</td>
                        <td className={cls(r)}>{pct(r)}</td>
                        <td className={r - cfg.hardStopPct < 0.05 ? "down" : "muted"}>{((r - cfg.hardStopPct) * 100).toFixed(1)} pts</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
        </section>

        <section className="panel span-5">
          <h2>
            <span>Risk decisions</span>
            <span>
              {plural(view.stats.hardStops, "stop")} · {plural(view.stats.btcCuts, "BTC cut")}
            </span>
          </h2>
          <div className="body scroll-260">
            <ul className="log">
              {view.decisions.map((d) => (
                <li key={d.id} title={d.detail}>
                  <span className={`tag ${d.action}`}>{d.action.toUpperCase()}</span>
                  <strong>{d.symbol}</strong> <span className="muted">{d.rule}</span> {d.detail}
                </li>
              ))}
            </ul>
          </div>
        </section>

        <section className="panel span-7">
          <h2>
            <span>Execution ledger · click a row to explain</span>
            <span>
              height {view.stats.ledgerHeight} · head {view.stats.ledgerHead} ·{" "}
              <span className={view.stats.ledgerValid ? "up" : "down"}>{view.stats.ledgerValid ? "chain verified" : "CHAIN BROKEN"}</span>
            </span>
          </h2>
          <div className="body scroll-320">
            <table>
              <thead>
                <tr>
                  <th>#</th>
                  <th>Time</th>
                  <th>Side</th>
                  <th>Token</th>
                  <th>Notional</th>
                  <th>Price</th>
                  <th>Reason</th>
                  <th>Hash</th>
                </tr>
              </thead>
              <tbody>
                {view.ledger.map((e) => (
                  <tr
                    key={e.seq}
                    className="clickable"
                    tabIndex={0}
                    onClick={() => setExplain(e)}
                    onKeyDown={(k: { key: string }) => (k.key === "Enter" || k.key === " ") && setExplain(e)}
                    title="Explain this trade"
                  >
                    <td>{e.seq}</td>
                    <td className="muted">{time(e.ts)}</td>
                    <td className={e.order.side === "buy" ? "up" : "down"}>{e.order.side.toUpperCase()}</td>
                    <td>{e.order.symbol}</td>
                    <td>{usd(e.order.notional)}</td>
                    <td>{px(e.order.price)}</td>
                    <td
                      className="muted"
                      style={{ maxWidth: 260, overflow: "hidden", textOverflow: "ellipsis", textAlign: "left" }}
                      title={e.order.reason}
                    >
                      {e.order.rule ? `[${e.order.rule}] ` : ""}
                      {e.order.reason}
                    </td>
                    <td className="muted">{e.hash}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section className="panel span-5">
          <h2>
            <span>Telemetry</span>
            <span>ring buffer</span>
          </h2>
          <div className="body scroll-320">
            <ul className="log">
              {view.telemetry.map((t, i) => (
                <li key={`${t.ts}-${i}`} className={t.level === "warn" ? "warn" : t.level === "error" ? "down" : ""} title={t.message}>
                  <span className="muted">{time(t.ts)}</span> <span className="muted">{t.type}</span> {t.message}
                </li>
              ))}
            </ul>
          </div>
        </section>

        <section className="panel span-12">
          <h2>
            <span>Adapters</span>
            <span>swap these for AWS-backed implementations (see comments in lib/adapters)</span>
          </h2>
          <div className="body">
            <table>
              <tbody>
                <tr>
                  <td>MarketStreamProvider</td>
                  <td style={{ textAlign: "left" }}>{view.adapterNames.market}</td>
                  <td className="muted" style={{ textAlign: "left" }}>
                    → Kinesis Data Streams / MSK, API Gateway WebSocket fan-out
                  </td>
                </tr>
                <tr>
                  <td>RiskEngine</td>
                  <td style={{ textAlign: "left" }}>{view.adapterNames.risk}</td>
                  <td className="muted" style={{ textAlign: "left" }}>
                    → Lambda or ECS, thresholds in AppConfig, decisions to EventBridge
                  </td>
                </tr>
                <tr>
                  <td>ExecutionLedger</td>
                  <td style={{ textAlign: "left" }}>{view.adapterNames.ledger}</td>
                  <td className="muted" style={{ textAlign: "left" }}>
                    → DynamoDB conditional writes + Streams → S3 Object Lock, KMS-signed head
                  </td>
                </tr>
                <tr>
                  <td>TelemetrySink</td>
                  <td style={{ textAlign: "left" }}>{view.adapterNames.telemetry}</td>
                  <td className="muted" style={{ textAlign: "left" }}>
                    → CloudWatch EMF metrics, ADOT → X-Ray traces, Firehose → S3
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>
      </div>

      {showSettings && <SettingsModal config={view.riskConfig} onApply={applySettings} onClose={closeSettings} />}
      {explain && <ExplainModal entry={explain} chainValid={view.stats.ledgerValid} onClose={closeExplain} />}

      <footer className="footer">
        Simulated demo. All prices, wallets, holders and fills are generated locally from a seeded random walk (seed {seed}). No API keys,
        no network calls, no real orders. Not financial advice.
      </footer>
    </main>
  );
}

function Header({ view, children }: { view: EngineView | null; children?: ReactNode }) {
  return (
    <header className="header">
      <span className="brand">AGENT TERMINAL</span>
      <span className="demo-badge" role="status">
        SIMULATED DEMO MODE
      </span>
      {view ? children : <span className="muted">Booting simulation…</span>}
    </header>
  );
}

function Kpi({ label, value, className = "" }: { label: string; value: string; className?: string }) {
  return (
    <div className="kpi">
      <span className="label">{label}</span>
      <span className={`value ${className}`}>{value}</span>
    </div>
  );
}

function Spark({ data, width = 80, height = 18 }: { data: number[]; width?: number; height?: number }) {
  if (data.length < 2) return null;
  const min = Math.min(...data);
  const max = Math.max(...data);
  const span = max - min || 1;
  const points = data
    .map((v, i) => `${((i / (data.length - 1)) * width).toFixed(1)},${(height - ((v - min) / span) * height).toFixed(1)}`)
    .join(" ");
  const up = data[data.length - 1] >= data[0];
  return (
    <svg
      className="spark"
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      style={{ color: up ? "var(--green)" : "var(--red)" }}
      aria-hidden
    >
      <polyline points={points} fill="none" stroke="currentColor" strokeWidth="1.4" />
    </svg>
  );
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

function ruleHitLabel(view: EngineView, id: RiskRuleId): string {
  const s = view.stats;
  const n = s.ruleHits[id];
  if (id === "BTC_DRAWDOWN_CUT") {
    const cuts = n - s.btcBlocked;
    return `${plural(s.btcCuts, "trigger")} · ${plural(cuts, "cut")} · ${s.btcBlocked} blocked`;
  }
  if (id === "POSITION_SIZING") return `${n} sized · ${s.resized} capped`;
  return plural(n, "hit");
}
