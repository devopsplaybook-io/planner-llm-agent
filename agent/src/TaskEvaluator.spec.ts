import { Config } from "./Config";
import type { PlannerTask } from "./PlannerClient";
import type { CliAgentClient, PromptOptions } from "./clients/CliAgent";
import {
  TaskEvaluator,
  buildEvaluationPrompt,
  fallbackEvaluation,
  parseEvaluation,
} from "./TaskEvaluator";

// The OpenTelemetry logger is mocked so it still reaches console.log for
// the logSpy assertions without requiring an initialized meter.
jest.mock("./OTelContext", () => {
  const logger = {
    info: (...args: unknown[]) => console.log(...args),
    warn: (...args: unknown[]) => console.log(...args),
    error: (...args: unknown[]) => console.log(...args),
  };
  return {
    OTelLogger: () => ({ createModuleLogger: () => logger }),
  };
});

const buildTask = (overrides: Partial<PlannerTask> & { id: string }): PlannerTask => ({
  projectId: "p1",
  title: `Task ${overrides.id}`,
  status: "To Do",
  priority: "medium",
  description: "Implement the feature",
  dateUpdated: "2026-09-10T00:00:00.000Z",
  comments: [],
  attachments: [],
  ...overrides,
});

type MockCli = CliAgentClient & {
  runPrompt: jest.Mock;
  checkAuthentication: jest.Mock;
  performTask: jest.Mock;
  listModels: jest.Mock;
  readUsage: jest.Mock;
  usageSummary: jest.Mock;
};

const buildMockCli = (): MockCli =>
  ({
    name: "mock",
    displayName: "Mock",
    authHint: "",
    checkAuthentication: jest.fn(),
    performTask: jest.fn(),
    runPrompt: jest.fn(),
    listModels: jest.fn(),
    readUsage: jest.fn().mockResolvedValue(null),
    usageSummary: jest.fn(),
  }) as unknown as MockCli;

const buildEvaluator = (
  mockCli: CliAgentClient,
  options: {
    model?: string;
    timeoutMs?: number;
    concurrency?: number;
    cacheCapacity?: number;
    cacheTtlMs?: number;
  } = {},
): TaskEvaluator => {
  const config = new Config();
  config.AGENT_UTILITY_MODEL = options.model ?? "qwen3-flash";
  return new TaskEvaluator(config, mockCli, {
    timeoutMs: options.timeoutMs,
    concurrency: options.concurrency,
    cacheCapacity: options.cacheCapacity,
    cacheTtlMs: options.cacheTtlMs,
  });
};

describe("TaskEvaluator", () => {
  let logSpy: jest.SpyInstance;

  beforeEach(() => {
    logSpy = jest.spyOn(console, "log").mockImplementation(jest.fn());
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe("utility model disabled", () => {
    it("makes zero LLM calls when AGENT_UTILITY_MODEL is unset", async () => {
      const mockCli = buildMockCli();
      const evaluator = buildEvaluator(mockCli, { model: "" });
      expect(evaluator.isEnabled()).toBe(false);

      const evaluations = await evaluator.evaluateAll([
        { task: buildTask({ id: "t1" }), projectName: "Projects" },
      ]);
      expect(evaluations.size).toBe(0);
      expect(mockCli.runPrompt).not.toHaveBeenCalled();
    });
  });

  describe("reply parsing", () => {
    it("parses a clean JSON reply", () => {
      expect(
        parseEvaluation('{"weight": 0.5, "conflicts": ["repo:acme/web"], "kind": "code-light"}'),
      ).toEqual({ weight: 0.5, conflicts: ["repo:acme/web"], kind: "code-light" });
    });

    it("parses a reply inside code fences or prose", () => {
      expect(
        parseEvaluation('```json\n{"weight": 0.25, "conflicts": [], "kind": "non-code"}\n```'),
      ).toEqual({ weight: 0.25, conflicts: [], kind: "non-code" });
      expect(
        parseEvaluation(
          'Here is my estimate:\n{"weight": 0.75, "conflicts": ["repo:acme/api"], "kind": "code-heavy"}\nHope that helps!',
        ),
      ).toEqual({ weight: 0.75, conflicts: ["repo:acme/api"], kind: "code-heavy" });
    });

    it("clamps an out-of-range weight", () => {
      expect(parseEvaluation('{"weight": 5, "conflicts": [], "kind": "code-heavy"}')?.weight).toBe(1);
      expect(parseEvaluation('{"weight": 0.05, "conflicts": [], "kind": "code-heavy"}')?.weight).toBe(0.25);
    });

    it("falls back when the weight is missing, invalid or the reply has no JSON", () => {
      expect(parseEvaluation('{"conflicts": [], "kind": "code-heavy"}')).toBeNull();
      expect(parseEvaluation('{"weight": "big", "conflicts": [], "kind": "code-heavy"}')).toBeNull();
      expect(parseEvaluation("no JSON at all")).toBeNull();
      expect(parseEvaluation("")).toBeNull();
    });

    it("normalizes the conflict keys and drops the ones without the repo shape", () => {
      expect(
        parseEvaluation(
          '{"weight": 0.5, "conflicts": ["repo:ACME/Web", "acme/api", "just a word", 42], "kind": "code-heavy"}',
        ),
      ).toEqual({
        weight: 0.5,
        conflicts: ["repo:acme/web", "repo:acme/api"],
        kind: "code-heavy",
      });
      expect(parseEvaluation('{"weight": 0.5}')).toEqual({
        weight: 0.5,
        conflicts: [],
        kind: "code-heavy",
      });
    });

    it("falls back to the code-heavy kind when the kind is unknown", () => {
      expect(parseEvaluation('{"weight": 0.5, "conflicts": [], "kind": "unknown"}')?.kind).toBe(
        "code-heavy",
      );
      expect(fallbackEvaluation()).toEqual({
        weight: 1,
        conflicts: [],
        kind: "code-heavy",
      });
    });
  });

  describe("evaluation", () => {
    it("evaluates a task with the utility model and returns the result", async () => {
      const mockCli = buildMockCli();
      mockCli.runPrompt.mockResolvedValue(
        '{"weight": 0.25, "conflicts": ["repo:acme/web"], "kind": "code-light"}',
      );
      const evaluator = buildEvaluator(mockCli);
      const evaluations = await evaluator.evaluateAll([
        { task: buildTask({ id: "t1" }), projectName: "Web" },
      ]);
      expect(evaluations.get("t1")).toEqual({
        weight: 0.25,
        conflicts: ["repo:acme/web"],
        kind: "code-light",
      });
      expect(mockCli.runPrompt).toHaveBeenCalledTimes(1);
      const [prompt, options] = mockCli.runPrompt.mock.calls[0] as [string, PromptOptions];
      expect(prompt).toContain("Task title: Task t1");
      expect(prompt).toContain("Project: Web");
      expect(prompt).toContain("Implement the feature");
      expect(options).toEqual({
        model: "qwen3-flash",
        timeoutMs: 30000,
        kind: "utility-eval",
        purpose: "utility-model evaluation 'Task t1'",
      });
    });

    it("trims the description and the latest comments in the prompt", () => {
      const prompt = buildEvaluationPrompt(
        buildTask({
          id: "t1",
          description: "x".repeat(3000),
          comments: [
            { id: "c1", userId: "u1", text: "oldest comment", dateCreated: "2026-09-01T00:00:00.000Z" },
            { id: "c2", userId: "u1", text: "older comment", dateCreated: "2026-09-02T00:00:00.000Z" },
            { id: "c3", userId: "u1", text: "older still", dateCreated: "2026-09-03T00:00:00.000Z" },
            { id: "c4", userId: "u1", text: "older", dateCreated: "2026-09-04T00:00:00.000Z" },
            { id: "c5", userId: "u1", text: "y".repeat(600), dateCreated: "2026-09-05T00:00:00.000Z" },
            { id: "c6", userId: "u1", text: "newest comment", dateCreated: "2026-09-06T00:00:00.000Z" },
          ],
        }),
        "Web",
      );
      expect(prompt).toContain(`${"x".repeat(2000)}...`);
      expect(prompt).not.toContain("oldest comment");
      expect(prompt).toContain("newest comment");
      expect(prompt).toContain(`${"y".repeat(500)}...`);
      expect(prompt).toContain("Project: Web");
    });

    it("uses (unknown) when the project name is empty", () => {
      const prompt = buildEvaluationPrompt(buildTask({ id: "t1" }), "");
      expect(prompt).toContain("Project: (unknown)");
    });

    it("caches the evaluation per task content version", async () => {
      const mockCli = buildMockCli();
      mockCli.runPrompt.mockResolvedValue('{"weight": 0.5, "conflicts": [], "kind": "code-light"}');
      const evaluator = buildEvaluator(mockCli);
      const task = buildTask({ id: "t1" });

      await evaluator.evaluateTask(task, "Web");
      await evaluator.evaluateTask(task, "Web");
      expect(mockCli.runPrompt).toHaveBeenCalledTimes(1);

      // A dateUpdated bump without content changes does not invalidate it.
      await evaluator.evaluateTask(
        { ...task, dateUpdated: "2026-09-11T00:00:00.000Z" },
        "Web",
      );
      expect(mockCli.runPrompt).toHaveBeenCalledTimes(1);

      // A real content change invalidates the cache.
      await evaluator.evaluateTask(
        { ...task, description: "Changed requirements" },
        "Web",
      );
      expect(mockCli.runPrompt).toHaveBeenCalledTimes(2);
    });

    it("keeps the cache across dateUpdated, status, label and agent-comment churn", async () => {
      const mockCli = buildMockCli();
      mockCli.runPrompt.mockResolvedValue('{"weight": 0.5, "conflicts": [], "kind": "code-light"}');
      const evaluator = buildEvaluator(mockCli);
      const task = buildTask({
        id: "t1",
        comments: [
          { id: "c1", userId: "human-1", text: "Please do it", dateCreated: "2026-09-01T00:00:00.000Z" },
        ],
      });

      await evaluator.evaluateTask(task, "Web", undefined, "agent-user");
      expect(mockCli.runPrompt).toHaveBeenCalledTimes(1);

      const churned = {
        ...task,
        status: "In Progress",
        labels: ["agent:started"],
        dateUpdated: "2026-09-11T00:00:00.000Z",
        comments: [
          ...task.comments,
          {
            id: "c2",
            userId: "agent-user",
            text: "Agent summary comment",
            dateCreated: "2026-09-11T00:00:00.000Z",
          },
        ],
      };
      await expect(
        evaluator.evaluateTask(churned, "Web", undefined, "agent-user"),
      ).resolves.toEqual({ weight: 0.5, conflicts: [], kind: "code-light" });
      expect(mockCli.runPrompt).toHaveBeenCalledTimes(1);

      // A new human comment changes the evaluation prompt and the cache key.
      await evaluator.evaluateTask(
        {
          ...churned,
          comments: [
            ...churned.comments,
            {
              id: "c3",
              userId: "human-1",
              text: "Actually also update the docs",
              dateCreated: "2026-09-12T00:00:00.000Z",
            },
          ],
        },
        "Web",
        undefined,
        "agent-user",
      );
      expect(mockCli.runPrompt).toHaveBeenCalledTimes(2);
    });

    it("invalidates the cache on title, description, project and human comment changes", async () => {
      const mockCli = buildMockCli();
      mockCli.runPrompt.mockResolvedValue('{"weight": 0.5, "conflicts": [], "kind": "code-light"}');
      const evaluator = buildEvaluator(mockCli);
      const task = buildTask({ id: "t1" });
      await evaluator.evaluateTask(task, "Web", undefined, "agent-user");
      expect(mockCli.runPrompt).toHaveBeenCalledTimes(1);

      await evaluator.evaluateTask({ ...task, title: "New title" }, "Web", undefined, "agent-user");
      expect(mockCli.runPrompt).toHaveBeenCalledTimes(2);

      await evaluator.evaluateTask(
        { ...task, title: "New title", description: "New description" },
        "Web",
        undefined,
        "agent-user",
      );
      expect(mockCli.runPrompt).toHaveBeenCalledTimes(3);

      await evaluator.evaluateTask(
        { ...task, title: "New title", description: "New description" },
        "Projects",
        undefined,
        "agent-user",
      );
      expect(mockCli.runPrompt).toHaveBeenCalledTimes(4);

      await evaluator.evaluateTask(
        {
          ...task,
          title: "New title",
          description: "New description",
          comments: [
            { id: "c1", userId: "human-1", text: "New human comment", dateCreated: "2026-09-13T00:00:00.000Z" },
          ],
        },
        "Projects",
        undefined,
        "agent-user",
      );
      expect(mockCli.runPrompt).toHaveBeenCalledTimes(5);
    });

    it("excludes agent-owned comments from the evaluation prompt only when the agent user is provided", () => {
      const task = buildTask({
        id: "t1",
        comments: [
          { id: "c1", userId: "human-1", text: "Human guidance", dateCreated: "2026-09-01T00:00:00.000Z" },
          { id: "c2", userId: "agent-user", text: "Agent summary", dateCreated: "2026-09-02T00:00:00.000Z" },
        ],
      });
      const withAgent = buildEvaluationPrompt(task, "Web", "agent-user");
      expect(withAgent).toContain("Human guidance");
      expect(withAgent).not.toContain("Agent summary");

      // Legacy callers without agentUserId keep the exact prompt inputs.
      const withoutAgent = buildEvaluationPrompt(task, "Web");
      expect(withoutAgent).toContain("Human guidance");
      expect(withoutAgent).toContain("Agent summary");
      expect(buildEvaluationPrompt(task, "Web", null)).toBe(withoutAgent);
    });

    it("evaluateAll passes the agent user id to the prompt and cache key", async () => {
      const mockCli = buildMockCli();
      mockCli.runPrompt.mockResolvedValue('{"weight": 0.5, "conflicts": [], "kind": "code-light"}');
      const evaluator = buildEvaluator(mockCli);
      const task = buildTask({
        id: "t1",
        comments: [
          { id: "c1", userId: "agent-user", text: "Agent summary", dateCreated: "2026-09-02T00:00:00.000Z" },
        ],
      });

      await evaluator.evaluateAll(
        [{ task, projectName: "Web" }],
        { agentUserId: "agent-user" },
      );
      const prompt = mockCli.runPrompt.mock.calls[0]![0] as string;
      expect(prompt).not.toContain("Agent summary");

      // Agent comment churn on the next poll does not re-evaluate.
      await evaluator.evaluateAll(
        [
          {
            task: {
              ...task,
              dateUpdated: "2026-09-11T00:00:00.000Z",
              comments: [
                ...task.comments,
                { id: "c2", userId: "agent-user", text: "Another agent comment", dateCreated: "2026-09-11T00:00:00.000Z" },
              ],
            },
            projectName: "Web",
          },
        ],
        { agentUserId: "agent-user" },
      );
      expect(mockCli.runPrompt).toHaveBeenCalledTimes(1);
    });

    it("falls back and logs once per content version when the model fails", async () => {
      const mockCli = buildMockCli();
      mockCli.runPrompt.mockRejectedValue(new Error("CLI is down"));
      const evaluator = buildEvaluator(mockCli);
      const task = buildTask({ id: "t1" });

      const evaluation = await evaluator.evaluateTask(task, "Web");
      expect(evaluation).toEqual(fallbackEvaluation());

      // The fallback is cached: no retry for the same content version, and
      // the failure is logged once, not per poll.
      await evaluator.evaluateTask(task, "Web");
      expect(mockCli.runPrompt).toHaveBeenCalledTimes(1);
      const failureLogs = logSpy.mock.calls.filter((call) =>
        String(call[0]).includes("Utility-model evaluation failed"),
      );
      expect(failureLogs).toHaveLength(1);

      // A changed content is retried and logs its own failure once.
      await evaluator.evaluateTask(
        { ...task, description: "Different description" },
        "Web",
      );
      expect(mockCli.runPrompt).toHaveBeenCalledTimes(2);
      const failureLogsAfter = logSpy.mock.calls.filter((call) =>
        String(call[0]).includes("Utility-model evaluation failed"),
      );
      expect(failureLogsAfter).toHaveLength(2);
    });

    it("falls back when the reply is not a valid evaluation", async () => {
      const mockCli = buildMockCli();
      mockCli.runPrompt.mockResolvedValue("I cannot answer that.");
      const evaluator = buildEvaluator(mockCli);
      const evaluation = await evaluator.evaluateTask(buildTask({ id: "t1" }), "Web");
      expect(evaluation).toEqual(fallbackEvaluation());
      expect(logSpy.mock.calls.some((call) => String(call[0]).includes("Utility-model evaluation failed"))).toBe(
        true,
      );
    });

    it("falls back when the utility model does not reply within the timeout", async () => {
      const mockCli = buildMockCli();
      mockCli.runPrompt.mockImplementation(() => {
        const timer = setTimeout(() => resolveHanging("late reply"), 5000);
        // Do not keep the jest process alive for the hanging reply.
        timer.unref?.();
        return hanging;
      });
      let resolveHanging: (value: string) => void = () => undefined;
      const hanging = new Promise<string>((resolve) => {
        resolveHanging = resolve;
      });
      const evaluator = buildEvaluator(mockCli, { timeoutMs: 20 });
      const evaluation = await evaluator.evaluateTask(buildTask({ id: "t1" }), "Web");
      expect(evaluation).toEqual(fallbackEvaluation());
      expect(logSpy.mock.calls.some((call) => String(call[0]).includes("did not reply within"))).toBe(
        true,
      );
    });

    it("falls back to the default bound when the configured timeout overflows the timer", () => {
      const mockCli = buildMockCli();
      const config = new Config();
      config.AGENT_UTILITY_MODEL = "qwen3-flash";
      config.AGENT_EVALUATION_TIMEOUT = 2147484;
      const evaluator = new TaskEvaluator(config, mockCli);
      expect(
        (evaluator as unknown as { timeoutMs: number }).timeoutMs,
      ).toBe(30000);

      config.AGENT_EVALUATION_TIMEOUT = 2147483;
      const maxEvaluator = new TaskEvaluator(config, mockCli);
      expect(
        (maxEvaluator as unknown as { timeoutMs: number }).timeoutMs,
      ).toBe(2147483000);
    });

    it("bounds the concurrent utility-model calls", async () => {
      const mockCli = buildMockCli();
      let concurrent = 0;
      let maxConcurrent = 0;
      mockCli.runPrompt.mockImplementation(async () => {
        concurrent++;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
        await new Promise((resolve) => setTimeout(resolve, 20));
        concurrent--;
        return '{"weight": 0.5, "conflicts": [], "kind": "code-light"}';
      });
      const evaluator = buildEvaluator(mockCli, { concurrency: 2 });
      const evaluations = await evaluator.evaluateAll(
        ["t1", "t2", "t3", "t4", "t5"].map((id) => ({
          task: buildTask({ id }),
          projectName: "Web",
        })),
      );
      expect(evaluations.size).toBe(5);
      expect(mockCli.runPrompt).toHaveBeenCalledTimes(5);
      expect(maxConcurrent).toBe(2);
    });

    it("never exceeds the concurrency limit when an acquire races a released slot", async () => {
      const mockCli = buildMockCli();
      const evaluator = buildEvaluator(mockCli, { concurrency: 2 });
      const semaphore = evaluator as unknown as {
        acquire(limit: number): Promise<void>;
        release(): void;
        readonly active: number;
      };

      await semaphore.acquire(1); // active = 1
      const waiting = semaphore.acquire(1); // queued behind the limit
      semaphore.release(); // active = 0, wakes the waiter
      void semaphore.acquire(1); // takes the freed slot first: active = 1
      await Promise.resolve(); // let the woken waiter resume
      const peak = semaphore.active;
      semaphore.release();
      await waiting;
      // The woken waiter must re-wait instead of incrementing to 2.
      expect(peak).toBeLessThanOrEqual(1);
    });

    it("lowers the batch concurrency to the process cap of the scheduler", async () => {
      const mockCli = buildMockCli();
      let concurrent = 0;
      let maxObserved = 0;
      mockCli.runPrompt.mockImplementation(async () => {
        concurrent++;
        maxObserved = Math.max(maxObserved, concurrent);
        await new Promise((resolve) => setTimeout(resolve, 20));
        concurrent--;
        return '{"weight": 0.5, "conflicts": [], "kind": "code-light"}';
      });
      const evaluator = buildEvaluator(mockCli, { concurrency: 3 });
      const evaluations = await evaluator.evaluateAll(
        ["t1", "t2", "t3", "t4"].map((id) => ({
          task: buildTask({ id }),
          projectName: "Web",
        })),
        // A scheduler process cap of 1: every evaluation is one CLI
        // process, so the batch runs strictly serially.
        { maxConcurrent: 1 },
      );
      expect(evaluations.size).toBe(4);
      expect(mockCli.runPrompt).toHaveBeenCalledTimes(4);
      expect(maxObserved).toBe(1);
    });
  });

  describe("bounded round, circuit breaker and cache bounds", () => {
    const realSleep = (ms: number): Promise<void> =>
      new Promise((resolve) => setTimeout(resolve, ms));

    it("bounds the round and lets a queued evaluation land in the cache in the background", async () => {
      const mockCli = buildMockCli();
      // The first evaluation hangs forever; the second resolves quickly.
      mockCli.runPrompt.mockImplementation(() => {
        if (mockCli.runPrompt.mock.calls.length === 1) {
          return new Promise<string>(() => undefined);
        }
        return new Promise<string>((resolve) => {
          const timer = setTimeout(
            () => resolve('{"weight": 0.5, "conflicts": [], "kind": "code-light"}'),
            30,
          );
          timer.unref?.();
        });
      });
      const evaluator = buildEvaluator(mockCli, {
        timeoutMs: 50,
        concurrency: 1,
      });
      const t1 = buildTask({ id: "t1" });
      const t2 = buildTask({ id: "t2" });

      const evaluations = await evaluator.evaluateAll([
        { task: t1, projectName: "Web" },
        { task: t2, projectName: "Web" },
      ]);
      // The round returned at the bound: both tasks carry the fallback for
      // this round (the first call timed out, the second had not run yet).
      expect(evaluations.get("t1")).toEqual(fallbackEvaluation());
      expect(evaluations.get("t2")).toEqual(fallbackEvaluation());

      // The evaluation queued behind the timed-out one keeps running and
      // its result lands in the cache for the next round.
      await realSleep(300);
      expect(mockCli.runPrompt).toHaveBeenCalledTimes(2);
      await expect(evaluator.evaluateTask(t2, "Web")).resolves.toEqual({
        weight: 0.5,
        conflicts: [],
        kind: "code-light",
      });
      expect(mockCli.runPrompt).toHaveBeenCalledTimes(2);
    });

    it("opens the circuit breaker after consecutive timeouts and skips the utility model during the cooldown", async () => {
      const mockCli = buildMockCli();
      mockCli.runPrompt.mockImplementation(
        () => new Promise<string>(() => undefined),
      );
      const evaluator = buildEvaluator(mockCli, {
        timeoutMs: 10,
        concurrency: 3,
      });

      // Three consecutive timeouts open the circuit.
      const inputs = ["t1", "t2", "t3"].map((id) => ({
        task: buildTask({ id }),
        projectName: "Web",
      }));
      const evaluations = await evaluator.evaluateAll(inputs);
      expect(mockCli.runPrompt).toHaveBeenCalledTimes(3);
      expect(evaluations.get("t1")).toEqual(fallbackEvaluation());
      // The per-call timeout catches settle in the macrotasks after the
      // round returned: let them run before the next round.
      await realSleep(30);

      // While the circuit is open the utility model is not called at all:
      // the cached evaluations still apply, the others fall back.
      mockCli.runPrompt.mockClear();
      const duringOpen = await evaluator.evaluateAll([
        { task: buildTask({ id: "t1" }), projectName: "Web" },
        { task: buildTask({ id: "t4" }), projectName: "Web" },
      ]);
      expect(mockCli.runPrompt).not.toHaveBeenCalled();
      expect(duringOpen.get("t1")).toEqual(fallbackEvaluation());
      expect(duringOpen.get("t4")).toEqual(fallbackEvaluation());

      // After the cooldown the calls resume.
      const nowSpy = jest
        .spyOn(Date, "now")
        .mockReturnValue(Date.now() + 6 * 60 * 1000);
      mockCli.runPrompt.mockResolvedValue(
        '{"weight": 0.75, "conflicts": [], "kind": "code-heavy"}',
      );
      const after = await evaluator.evaluateAll([
        { task: buildTask({ id: "t4" }), projectName: "Web" },
      ]);
      expect(mockCli.runPrompt).toHaveBeenCalledTimes(1);
      expect(after.get("t4")?.weight).toBe(0.75);
      nowSpy.mockRestore();
    });

    it("evicts the least recently used evaluations beyond the cache capacity", async () => {
      const mockCli = buildMockCli();
      mockCli.runPrompt.mockResolvedValue(
        '{"weight": 0.5, "conflicts": [], "kind": "code-light"}',
      );
      const evaluator = buildEvaluator(mockCli, { cacheCapacity: 2 });

      await evaluator.evaluateTask(buildTask({ id: "t1" }), "Web");
      await evaluator.evaluateTask(buildTask({ id: "t2" }), "Web");
      await evaluator.evaluateTask(buildTask({ id: "t3" }), "Web"); // evicts t1
      expect(mockCli.runPrompt).toHaveBeenCalledTimes(3);

      await evaluator.evaluateTask(buildTask({ id: "t1" }), "Web"); // re-evaluated
      expect(mockCli.runPrompt).toHaveBeenCalledTimes(4);

      await evaluator.evaluateTask(buildTask({ id: "t3" }), "Web"); // still cached
      expect(mockCli.runPrompt).toHaveBeenCalledTimes(4);
    });

    it("drops the cached evaluations past the TTL", async () => {
      const mockCli = buildMockCli();
      mockCli.runPrompt.mockResolvedValue(
        '{"weight": 0.5, "conflicts": [], "kind": "code-light"}',
      );
      const evaluator = buildEvaluator(mockCli, { cacheTtlMs: 50 });
      const task = buildTask({ id: "t1" });

      await evaluator.evaluateTask(task, "Web");
      await evaluator.evaluateTask(task, "Web");
      expect(mockCli.runPrompt).toHaveBeenCalledTimes(1);

      const nowSpy = jest
        .spyOn(Date, "now")
        .mockReturnValue(Date.now() + 60 * 1000);
      await evaluator.evaluateTask(task, "Web");
      expect(mockCli.runPrompt).toHaveBeenCalledTimes(2);
      nowSpy.mockRestore();
    });
  });
});
