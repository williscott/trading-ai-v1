import { useState, type ChangeEvent, type FormEvent } from "react";
import { RISK_CONFIG, cloneConfig, validateRiskConfig, type RiskConfig } from "@/lib/adapters/RiskEngine";
import Modal from "./Modal";

type Unit = "$" | "%" | "ticks";

interface Field {
  key: string;
  group: string;
  label: string;
  unit: Unit;
  /** Value shown in the form (percent fields are shown as 0–100). */
  get(c: RiskConfig): number;
  set(c: RiskConfig, v: number): void;
}

const pctField = (
  key: string,
  group: string,
  label: string,
  get: (c: RiskConfig) => number,
  set: (c: RiskConfig, v: number) => void,
): Field => ({ key, group, label, unit: "%", get: (c) => round(get(c) * 100), set: (c, v) => set(c, v / 100) });

const FIELDS: Field[] = [
  {
    key: "copyMin",
    group: "1 · Copy trade minimum (crypto)",
    label: "Minimum leader trade",
    unit: "$",
    get: (c) => c.copyMinUsd,
    set: (c, v) => (c.copyMinUsd = v),
  },
  pctField(
    "fomoPct",
    "2 · FOMO holder guard (crypto)",
    "Block if holders grow by",
    (c) => c.fomo.maxHolderGrowthPct,
    (c, v) => (c.fomo.maxHolderGrowthPct = v),
  ),
  {
    key: "fomoLook",
    group: "2 · FOMO holder guard (crypto)",
    label: "…within",
    unit: "ticks",
    get: (c) => c.fomo.lookbackTicks,
    set: (c, v) => (c.fomo.lookbackTicks = v),
  },
  pctField(
    "low",
    "3 · Tiered sizing",
    "Low conviction",
    (c) => c.sizing.low,
    (c, v) => (c.sizing.low = v),
  ),
  pctField(
    "medium",
    "3 · Tiered sizing",
    "Medium conviction",
    (c) => c.sizing.medium,
    (c, v) => (c.sizing.medium = v),
  ),
  pctField(
    "high",
    "3 · Tiered sizing",
    "High conviction",
    (c) => c.sizing.high,
    (c, v) => (c.sizing.high = v),
  ),
  pctField(
    "mcap",
    "3 · Tiered sizing",
    "Max % of crypto market cap",
    (c) => c.sizing.maxMcapPct,
    (c, v) => (c.sizing.maxMcapPct = v),
  ),
  // Shown as a positive "loss" so users type 20 for a -20% stop.
  pctField(
    "stop",
    "4 · Hard stop",
    "Close a position at a loss of",
    (c) => -c.hardStopPct,
    (c, v) => (c.hardStopPct = -v),
  ),
  pctField(
    "btcDrop",
    "5 · BTC drawdown cut (crypto + BTC futures)",
    "Trigger when BTC drops",
    (c) => c.btcCut.dropPct,
    (c, v) => (c.btcCut.dropPct = v),
  ),
  {
    key: "btcWin",
    group: "5 · BTC drawdown cut (crypto + BTC futures)",
    label: "…from its high over",
    unit: "ticks",
    get: (c) => c.btcCut.windowTicks,
    set: (c, v) => (c.btcCut.windowTicks = v),
  },
  pctField(
    "btcCut",
    "5 · BTC drawdown cut (crypto + BTC futures)",
    "Cut exposure by",
    (c) => c.btcCut.reduceFraction,
    (c, v) => (c.btcCut.reduceFraction = v),
  ),
  pctField(
    "btcRearm",
    "5 · BTC drawdown cut (crypto + BTC futures)",
    "Resume buying within",
    (c) => c.btcCut.rearmPct,
    (c, v) => (c.btcCut.rearmPct = v),
  ),
];

function round(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function toForm(c: RiskConfig): Record<string, string> {
  return Object.fromEntries(FIELDS.map((f) => [f.key, String(f.get(c))]));
}

function fromForm(form: Record<string, string>): { config: RiskConfig; errors: string[] } {
  const config = cloneConfig(RISK_CONFIG);
  const errors: string[] = [];
  for (const f of FIELDS) {
    const raw = form[f.key]?.trim() ?? "";
    const v = Number(raw);
    if (raw === "" || !Number.isFinite(v)) {
      errors.push(`${f.label}: enter a number`);
      continue;
    }
    f.set(config, v);
  }
  return { config, errors: errors.length ? errors : validateRiskConfig(config) };
}

export default function SettingsModal({
  config,
  onApply,
  onClose,
}: {
  config: RiskConfig;
  /** Returns errors from the engine, or an empty list on success. */
  onApply: (c: RiskConfig) => string[];
  onClose: () => void;
}) {
  const [form, setForm] = useState(() => toForm(config));
  const [errors, setErrors] = useState<string[]>([]);
  const [saved, setSaved] = useState(false);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const parsed = fromForm(form);
    const errs = parsed.errors.length ? parsed.errors : onApply(parsed.config);
    setErrors(errs);
    setSaved(errs.length === 0);
  };

  const groups = Array.from(new Set(FIELDS.map((f) => f.group)));

  return (
    <Modal title="Risk settings" onClose={onClose}>
      <p className="muted small">
        Changes apply to the running simulation right away, stay in place when you press Reset, and are logged in Telemetry.
      </p>
      <form onSubmit={submit} className="settings">
        {groups.map((g) => (
          <fieldset key={g}>
            <legend>{g}</legend>
            {FIELDS.filter((f) => f.group === g).map((f) => (
              <label key={f.key} className="field">
                <span>{f.label}</span>
                <span className="input-wrap">
                  {f.unit === "$" && <span className="unit">$</span>}
                  <input
                    type="number"
                    inputMode="decimal"
                    step="any"
                    value={form[f.key]}
                    onChange={(e: ChangeEvent<HTMLInputElement>) => {
                      setForm({ ...form, [f.key]: e.target.value });
                      setSaved(false);
                    }}
                  />
                  {f.unit !== "$" && <span className="unit">{f.unit}</span>}
                </span>
              </label>
            ))}
          </fieldset>
        ))}

        {errors.length > 0 && (
          <ul className="form-errors" role="alert">
            {errors.map((e) => (
              <li key={e}>{e}</li>
            ))}
          </ul>
        )}
        {saved && <p className="up">Applied. The risk engine is using the new settings.</p>}

        <div className="form-actions">
          <button
            type="button"
            onClick={() => {
              setForm(toForm(RISK_CONFIG));
              setErrors([]);
              setSaved(false);
            }}
          >
            Restore defaults
          </button>
          <button type="button" onClick={onClose}>
            Close
          </button>
          <button type="submit" className="primary">
            Apply
          </button>
        </div>
      </form>
    </Modal>
  );
}
