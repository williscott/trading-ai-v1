import type { EquityPoint } from "@/lib/sim/engine";

const W = 1000;
const H = 160;
const PAD = 8;

const usd = (n: number) => `${n < 0 ? "-" : ""}$${Math.abs(Math.round(n)).toLocaleString("en-US")}`;

/** Neon equity curve with the starting-cash baseline and BTC-cut markers. */
export default function EquityChart({ points, cutTicks, start }: { points: EquityPoint[]; cutTicks: number[]; start: number }) {
  if (points.length < 2) {
    return <div className="muted chart-empty">Collecting data…</div>;
  }

  const values = points.map((p) => p.equity);
  const min = Math.min(start, ...values);
  const max = Math.max(start, ...values);
  const span = max - min || 1;
  const t0 = points[0].tick;
  const t1 = points[points.length - 1].tick;
  const tSpan = t1 - t0 || 1;
  const x = (tick: number) => ((tick - t0) / tSpan) * W;
  const y = (v: number) => PAD + (1 - (v - min) / span) * (H - PAD * 2);

  const line = points.map((p) => `${x(p.tick).toFixed(1)},${y(p.equity).toFixed(1)}`).join(" ");
  const area = `0,${H} ${line} ${W},${H}`;
  const last = values[values.length - 1];
  const up = last >= start;

  // Max drawdown over the visible window: largest fall from a running peak.
  let peak = values[0];
  let maxDd = 0;
  for (const v of values) {
    peak = Math.max(peak, v);
    maxDd = Math.max(maxDd, peak > 0 ? 1 - v / peak : 0);
  }

  return (
    <div className="chart">
      <div className="chart-stats">
        <span>
          <span className="muted">Now </span>
          <strong className={up ? "up" : "down"}>{usd(last)}</strong>
        </span>
        <span>
          <span className="muted">High </span>
          {usd(Math.max(...values))}
        </span>
        <span>
          <span className="muted">Low </span>
          {usd(Math.min(...values))}
        </span>
        <span>
          <span className="muted">Max drawdown </span>
          <span className="down">-{(maxDd * 100).toFixed(1)}%</span>
        </span>
        <span className="muted">
          <span className="legend-cut" /> BTC cut
        </span>
      </div>
      <svg
        className="chart-svg"
        viewBox={`0 0 ${W} ${H}`}
        preserveAspectRatio="none"
        role="img"
        aria-label={`Equity ${usd(last)}, started at ${usd(start)}`}
      >
        <defs>
          <linearGradient id="eq-fill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={up ? "#39ff88" : "#ff3d7f"} stopOpacity="0.35" />
            <stop offset="100%" stopColor={up ? "#39ff88" : "#ff3d7f"} stopOpacity="0" />
          </linearGradient>
        </defs>
        {cutTicks.map((t) => (
          <line key={t} x1={x(t)} x2={x(t)} y1={0} y2={H} className="chart-cut" vectorEffect="non-scaling-stroke" />
        ))}
        <line x1={0} x2={W} y1={y(start)} y2={y(start)} className="chart-base" vectorEffect="non-scaling-stroke" />
        <polygon points={area} fill="url(#eq-fill)" />
        <polyline
          points={line}
          fill="none"
          stroke={up ? "var(--green)" : "var(--red)"}
          strokeWidth="2"
          vectorEffect="non-scaling-stroke"
          className="chart-line"
        />
      </svg>
      <div className="chart-axis muted">
        <span>tick {t0}</span>
        <span>dashed line = starting cash {usd(start)}</span>
        <span>tick {t1}</span>
      </div>
    </div>
  );
}
