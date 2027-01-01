import type { StandardMeter } from "@devopsplaybook.io/otel-utils";
import { AgentSessionMetrics, AgentSessionRecord } from "./AgentSessionMetrics";

// Fake meter provider recording the created instruments.
function createMeterMock() {
  const histograms: Record<string, { record: jest.Mock }> = {};
  const meterProvider = {
    createHistogram: jest.fn((key: string) => {
      histograms[key] = { record: jest.fn() };
      return histograms[key];
    }),
  };
  return { meterProvider, histograms };
}

const buildSession = (
  overrides: Partial<AgentSessionRecord> = {},
): AgentSessionRecord => ({
  agent: "qoder",
  model: "claude-opus-4-1",
  durationMs: 12345,
  status: "success",
  ...overrides,
});

describe("AgentSessionMetrics", () => {
  it("creates the session duration instrument on the meter provider", () => {
    const { meterProvider } = createMeterMock();
    new AgentSessionMetrics(meterProvider as unknown as StandardMeter);

    expect(meterProvider.createHistogram).toHaveBeenCalledWith(
      "session.duration",
      { unprefixed: true },
    );
  });

  it("records the duration in seconds with the agent, model and status", () => {
    const { meterProvider, histograms } = createMeterMock();
    const metrics = new AgentSessionMetrics(
      meterProvider as unknown as StandardMeter,
    );

    metrics.record(buildSession());

    expect(histograms["session.duration"].record).toHaveBeenCalledWith(12.345, {
      agent: "qoder",
      model: "claude-opus-4-1",
      status: "success",
      kind: "task",
    });
  });

  it("records error sessions with the error status", () => {
    const { meterProvider, histograms } = createMeterMock();
    const metrics = new AgentSessionMetrics(
      meterProvider as unknown as StandardMeter,
    );

    metrics.record(buildSession({ model: "auto", status: "error" }));

    expect(histograms["session.duration"].record).toHaveBeenCalledWith(12.345, {
      agent: "qoder",
      model: "auto",
      status: "error",
      kind: "task",
    });
  });

  it("records timeout sessions with the timeout status", () => {
    const { meterProvider, histograms } = createMeterMock();
    const metrics = new AgentSessionMetrics(
      meterProvider as unknown as StandardMeter,
    );

    metrics.record(buildSession({ model: "auto", status: "timeout" }));

    expect(histograms["session.duration"].record).toHaveBeenCalledWith(12.345, {
      agent: "qoder",
      model: "auto",
      status: "timeout",
      kind: "task",
    });
  });

  it("records the usage and context instruments with the kind label", () => {
    const { meterProvider, histograms } = createMeterMock();
    const metrics = new AgentSessionMetrics(
      meterProvider as unknown as StandardMeter,
    );

    metrics.record(
      buildSession({
        kind: "utility-eval",
        credits: 2.5,
        costUsd: 0.13,
        contextTokens: 1200,
        inputTokens: 1000,
        outputTokens: 200,
        cacheReadTokens: 100,
        cacheWriteTokens: 50,
        turns: 4,
      }),
    );

    const labels = {
      agent: "qoder",
      model: "claude-opus-4-1",
      status: "success",
      kind: "utility-eval",
    };
    expect(histograms["session.credits"].record).toHaveBeenCalledWith(2.5, labels);
    expect(histograms["session.cost_usd"].record).toHaveBeenCalledWith(0.13, labels);
    expect(histograms["session.context_tokens"].record).toHaveBeenCalledWith(1200, labels);
    expect(histograms["session.turns"].record).toHaveBeenCalledWith(4, labels);
    expect(meterProvider.createHistogram).toHaveBeenCalledWith(
      "session.credits",
      { unprefixed: true },
    );
    expect(meterProvider.createHistogram).toHaveBeenCalledWith(
      "session.cost_usd",
      { unprefixed: true },
    );
    expect(meterProvider.createHistogram).toHaveBeenCalledWith(
      "session.context_tokens",
      { unprefixed: true },
    );
    expect(meterProvider.createHistogram).toHaveBeenCalledWith(
      "session.turns",
      { unprefixed: true },
    );
  });

  it("skips the usage instruments when the CLI reports no usage", () => {
    const { meterProvider, histograms } = createMeterMock();
    const metrics = new AgentSessionMetrics(
      meterProvider as unknown as StandardMeter,
    );

    metrics.record(buildSession({ kind: "agent-note" }));

    expect(histograms["session.duration"].record).toHaveBeenCalledWith(12.345, {
      agent: "qoder",
      model: "claude-opus-4-1",
      status: "success",
      kind: "agent-note",
    });
    expect(histograms["session.credits"].record).not.toHaveBeenCalled();
    expect(histograms["session.cost_usd"].record).not.toHaveBeenCalled();
    expect(histograms["session.context_tokens"].record).not.toHaveBeenCalled();
    expect(histograms["session.turns"].record).not.toHaveBeenCalled();
  });

  it("does not throw when a usage instrument fails after creation", () => {
    const { meterProvider, histograms } = createMeterMock();
    const metrics = new AgentSessionMetrics(
      meterProvider as unknown as StandardMeter,
    );
    histograms["session.credits"].record.mockImplementation(() => {
      throw new Error("export failed");
    });

    expect(() =>
      metrics.record(buildSession({ credits: 1.5, costUsd: 0.2, turns: 2 })),
    ).not.toThrow();
    expect(histograms["session.duration"].record).toHaveBeenCalled();
  });

  it("stays disabled when the meter provider fails", () => {
    const meterProvider = {
      createHistogram: jest.fn(() => {
        throw new Error("no meter");
      }),
    };
    const metrics = new AgentSessionMetrics(
      meterProvider as unknown as StandardMeter,
    );

    expect(() => metrics.record(buildSession())).not.toThrow();
  });

  it("does not throw when recording fails after a successful creation", () => {
    const { meterProvider, histograms } = createMeterMock();
    const metrics = new AgentSessionMetrics(
      meterProvider as unknown as StandardMeter,
    );
    histograms["session.duration"].record.mockImplementation(() => {
      throw new Error("export failed");
    });

    expect(() => metrics.record(buildSession())).not.toThrow();
  });

  it("stays disabled when OpenTelemetry is not initialized", () => {
    // Without an injected provider the helper falls back to the module
    // meter, which is uninitialized here.
    const metrics = new AgentSessionMetrics();

    expect(() => metrics.record(buildSession())).not.toThrow();
  });
});
