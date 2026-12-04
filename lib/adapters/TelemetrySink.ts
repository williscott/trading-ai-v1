import type { Metric, TelemetryEvent } from "../types";

/**
 * TelemetrySink: structured events and numeric metrics from every agent,
 * the risk engine and the execution path.
 *
 * AWS mapping (production):
 * - Metrics: CloudWatch Embedded Metric Format (EMF) lines written to stdout
 *   from Lambda / ECS, so metrics come out of logs with no extra API calls.
 *   Alarms on e.g. RiskRejects, HardStops, BtcCutTriggered.
 * - Traces: AWS Distro for OpenTelemetry (ADOT) -> AWS X-Ray, one trace per
 *   signal from agent -> risk -> execution -> ledger.
 * - Event archive: Amazon Data Firehose -> S3, queried with Athena.
 *
 * The demo keeps a bounded in-memory ring buffer for the UI.
 */
export interface TelemetrySink {
  readonly name: string;
  emit(event: Omit<TelemetryEvent, "ts"> & { ts?: number }): void;
  metric(name: string, value: number, unit?: Metric["unit"]): void;
  recentEvents(limit?: number): TelemetryEvent[];
  counters(): Record<string, number>;
}

export class InMemoryTelemetrySink implements TelemetrySink {
  readonly name = "InMemoryTelemetrySink (ring buffer)";
  private events: TelemetryEvent[] = [];
  private totals: Record<string, number> = {};

  constructor(private readonly capacity = 200) {}

  emit(event: Omit<TelemetryEvent, "ts"> & { ts?: number }): void {
    this.events.push({ ts: event.ts ?? Date.now(), ...event } as TelemetryEvent);
    if (this.events.length > this.capacity) this.events.splice(0, this.events.length - this.capacity);
  }

  metric(name: string, value: number, _unit: Metric["unit"] = "Count"): void {
    // In production this would be an EMF log line; here we keep running totals.
    this.totals[name] = (this.totals[name] ?? 0) + value;
  }

  recentEvents(limit = 50): TelemetryEvent[] {
    return this.events.slice(-limit).reverse();
  }

  counters(): Record<string, number> {
    return { ...this.totals };
  }
}
