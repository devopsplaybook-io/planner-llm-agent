import type { StandardMeter } from "@devopsplaybook.io/otel-utils";
import { OTelMeter } from "./OTelContext";
import type { PromptKind } from "./clients/CliAgent";

// One agent session = one CLI process (task run, helper prompt or auth probe).
export interface AgentSessionRecord {
  agent: string;
  model: string;
  durationMs: number;
  status: "success" | "error" | "timeout";
  kind?: PromptKind;
  credits?: number;
  costUsd?: number;
  contextTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  turns?: number;
}

// Instrument types derived from the meter factory: the agent has no direct
// @opentelemetry/api dependency (same trick as Agent.ts).
type Histogram = ReturnType<ReturnType<typeof OTelMeter>["createHistogram"]>;

// OpenTelemetry metrics of the agent sessions (one data point per CLI
// invocation). The metrics are silently disabled when OpenTelemetry is not
// initialized (e.g. in tests) and recording never fails a task.
export class AgentSessionMetrics {
  private sessionDuration: Histogram | null = null;
  private sessionCredits: Histogram | null = null;
  private sessionCostUsd: Histogram | null = null;
  private sessionContextTokens: Histogram | null = null;
  private sessionTurns: Histogram | null = null;

  constructor(meterProvider?: StandardMeter) {
    try {
      const meter = meterProvider ?? OTelMeter();
      this.sessionDuration = meter.createHistogram("session.duration", {
        unprefixed: true,
      });
      this.sessionCredits = meter.createHistogram("session.credits", {
        unprefixed: true,
      });
      this.sessionCostUsd = meter.createHistogram("session.cost_usd", {
        unprefixed: true,
      });
      this.sessionContextTokens = meter.createHistogram(
        "session.context_tokens",
        { unprefixed: true },
      );
      this.sessionTurns = meter.createHistogram("session.turns", {
        unprefixed: true,
      });
    } catch {
      // OpenTelemetry not initialized: the metrics stay disabled.
    }
  }

  // Best-effort: a metrics failure must never fail a task.
  public record(session: AgentSessionRecord): void {
    try {
      const labels = {
        agent: session.agent,
        model: session.model,
        status: session.status,
        kind: session.kind ?? "task",
      };
      this.sessionDuration?.record(session.durationMs / 1000, labels);
      if (isFiniteNumber(session.credits)) {
        this.sessionCredits?.record(session.credits, labels);
      }
      if (isFiniteNumber(session.costUsd)) {
        this.sessionCostUsd?.record(session.costUsd, labels);
      }
      if (isFiniteNumber(session.contextTokens)) {
        this.sessionContextTokens?.record(session.contextTokens, labels);
      }
      if (isFiniteNumber(session.turns)) {
        this.sessionTurns?.record(session.turns, labels);
      }
    } catch {
      // Best-effort: metrics are diagnostics only.
    }
  }
}

function isFiniteNumber(value: number | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value);
}
