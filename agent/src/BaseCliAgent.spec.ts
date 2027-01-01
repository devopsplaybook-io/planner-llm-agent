import * as fse from "fs-extra";
import * as os from "os";
import * as path from "path";
import type { AgentActionsConfig } from "./AgentActions";
import { Config } from "./Config";
import { BaseCliAgent, CliTimeoutError, MODEL_LIST_FAILURE_TTL_MS, extractTaskModel, resolveModel, resolveTaskTimeoutSeconds } from "./clients/BaseCliAgent";
import { CliAbortedError, runCli } from "./CliUtils";
import type { RunCliOptions } from "./CliUtils";
import { invalidateSkillsCache } from "./CoreSkills";
import type { PlannerTask } from "./PlannerClient";
import type { PromptOptions, TaskOptions } from "./clients/CliAgent";
import type { CliUsageMetrics } from "./clients/CliOutput";

// Real fs-extra with counted directory/file reads: the skills-listing cache
// tests assert that a second task prompt performs no disk scan.
jest.mock("fs-extra", () => {
  const actual = jest.requireActual("fs-extra");
  return {
    ...actual,
    readdir: jest.fn((...args: unknown[]) =>
      (actual.readdir as (...inputs: unknown[]) => unknown)(...args),
    ),
    readFile: jest.fn((...args: unknown[]) =>
      (actual.readFile as (...inputs: unknown[]) => unknown)(...args),
    ),
  };
});

jest.mock("./OTelContext", () => {
  // One logger instance per module name: tests can assert the lines logged
  // by a specific module (e.g. 'cli-agent').
  const moduleLoggers: Record<
    string,
    { debug: jest.Mock; info: jest.Mock; warn: jest.Mock; error: jest.Mock }
  > = {};
  // Session metric instruments, recreated on every instrument creation so
  // a fresh client always gets fresh mocks.
  const histograms: Record<string, { record: jest.Mock }> = {};
  // Spans created by the client (root and stage spans), with the recorded
  // attributes and the end/recordException calls.
  const spans: {
    name: string;
    parent: unknown;
    attributes: Record<string, unknown>;
    end: jest.Mock;
    setAttribute: jest.Mock;
    recordException: jest.Mock;
  }[] = [];
  return {
    OTelTracer: jest.fn(() => ({
      startSpan: jest.fn((name: string, parent?: unknown) => {
        const span = {
          name,
          parent,
          attributes: {} as Record<string, unknown>,
          end: jest.fn(),
          setAttribute: jest.fn(),
          recordException: jest.fn(),
        };
        span.setAttribute.mockImplementation((key: string, value: unknown) => {
          span.attributes[key] = value;
        });
        spans.push(span);
        return span;
      }),
    })),
    OTelLogger: jest.fn(() => ({
      createModuleLogger: jest.fn((module: string) => {
        if (!moduleLoggers[module]) {
          moduleLoggers[module] = {
            debug: jest.fn(),
            info: jest.fn(),
            warn: jest.fn(),
            error: jest.fn(),
          };
        }
        return moduleLoggers[module];
      }),
    })),
    OTelMeter: jest.fn(() => ({
      createHistogram: jest.fn((key: string) => {
        histograms[key] = { record: jest.fn() };
        return histograms[key];
      }),
    })),
    __moduleLoggers: moduleLoggers,
    __histograms: histograms,
    __spans: spans,
  };
});

jest.mock("./CliUtils", () => ({
  // The real module provides CliAbortedError/isCliAbortError (used by the
  // abort handling of runAgentCli); only the CLI invocations are mocked.
  ...jest.requireActual("./CliUtils"),
  runCli: jest.fn(),
  extractErrorDetail: jest.fn(() => "error detail"),
}));

const MockedRunCli = runCli as unknown as jest.Mock;

// BaseCliAgent logs through the 'cli-agent' module logger: grab its info
// mock to assert the logged lines.
const otelMock = jest.requireMock("./OTelContext") as {
  __moduleLoggers: Record<
    string,
    { info: jest.Mock; warn: jest.Mock; error: jest.Mock }
  >;
  __histograms: Record<string, { record: jest.Mock }>;
  __spans: {
    name: string;
    parent: unknown;
    attributes: Record<string, unknown>;
    end: jest.Mock;
    setAttribute: jest.Mock;
    recordException: jest.Mock;
  }[];
};
const moduleLoggers = otelMock.__moduleLoggers;
const baseCliAgentLogInfo = moduleLoggers["cli-agent"].info;

// Concrete adapter exposing the abstract methods with recorded calls.
class TestCliAgent extends BaseCliAgent {
  readonly name = "test";
  readonly displayName = "Test CLI";
  readonly authHint = "hint";

  // Records the onInvocationSettled hook calls (exposed for assertions).
  readonly settledCalls: string[][] = [];

  protected cliCommand(): string {
    return "test-cli";
  }

  protected buildAuthCheckArgs(probePrompt: string): string[] {
    return ["auth", probePrompt];
  }

  protected buildPromptArgs(prompt: string, model: string | null): string[] {
    return ["--model", model ?? "auto", "--prompt", prompt];
  }

  protected async parseReply(
    result: { stdout: string; stderr: string },
  ): Promise<string | null> {
    return result.stdout.trim() || null;
  }

  protected extractUsage(): number | null {
    return null;
  }

  protected usageLabel(): string {
    return "Units";
  }

  protected buildListModelArgs(): string[] | null {
    return null;
  }

  protected parseModelList(_stdout: string): string[] {
    return [];
  }

  protected onInvocationSettled(args: string[]): void {
    this.settledCalls.push(args);
  }
}

// Adapter overriding the standalone helper invocation, for the lean-helper
// hook tests.
class LeanTestCliAgent extends TestCliAgent {
  protected buildStandalonePromptArgs(
    prompt: string,
    model: string | null,
  ): string[] {
    return ["--standalone", prompt, "--lean-model", model ?? "auto"];
  }
}

// Adapter exposing the session hooks and structured usage extraction.
class SessionTestCliAgent extends TestCliAgent {
  protected buildSessionArgs(
    mode: "new" | "resume" | "fork",
    id: string,
  ): string[] | null {
    if (mode === "new") return ["--session-id", id];
    if (mode === "resume") return ["--resume", id];
    return ["--resume", id, "--fork-session"];
  }

  protected extractSessionId(stdout: string): string | null {
    try {
      const body = JSON.parse(stdout) as { session_id?: unknown };
      return typeof body.session_id === "string" ? body.session_id : null;
    } catch {
      return null;
    }
  }

  protected async extractSessionUsage(
    result: { stdout: string; stderr: string },
  ): Promise<CliUsageMetrics> {
    try {
      const body = JSON.parse(result.stdout) as { usage?: CliUsageMetrics };
      return body.usage ?? {};
    } catch {
      return {};
    }
  }

  protected async parseReply(
    result: { stdout: string; stderr: string },
  ): Promise<string | null> {
    try {
      const body = JSON.parse(result.stdout) as { result?: unknown };
      if (typeof body.result === "string") return body.result;
    } catch {
      // fall back to the raw output
    }
    return result.stdout.trim() || null;
  }
}

// Adapter exposing a model listing, for the listing-cache tests.
class ListableTestCliAgent extends TestCliAgent {
  protected buildListModelArgs(): string[] | null {
    return ["--list-models"];
  }

  protected parseModelList(stdout: string): string[] {
    return stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  }
}

const buildTask = (): PlannerTask => ({
  id: "task-1",
  projectId: "p1",
  title: "Task 1",
  status: "To Do",
  priority: "medium",
  description: "Do things",
  dateUpdated: "2026-09-10T00:00:00.000Z",
  comments: [],
  attachments: [],
});

// Minimal actions config with an actions default model.
const agentActions: AgentActionsConfig = {
  defaultModel: "actions-default-model",
  defaultTimeout: null,
  actions: [],
};

describe("BaseCliAgent", () => {
  let dataDir: string;
  let agent: TestCliAgent;

  beforeEach(() => {
    MockedRunCli.mockReset();
    MockedRunCli.mockResolvedValue({ stdout: "CLI reply\n", stderr: "" });
    otelMock.__spans.length = 0;
    // The skills listing cache is module-global: start every test cold.
    invalidateSkillsCache();
    (fse.readdir as unknown as jest.Mock).mockClear();
    (fse.readFile as unknown as jest.Mock).mockClear();
    dataDir = path.join(os.tmpdir(), `base-cli-agent-spec-${Date.now()}`);
    const config = new Config();
    config.DATA_DIR = dataDir;
    // Hermetic core skills: an empty fixture directory (the default would
    // resolve to the repository's agent/skills directory).
    config.CORE_SKILLS_PATH = path.join(dataDir, "core-skills");
    agent = new TestCliAgent(config, agentActions);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.requireActual("fs-extra").removeSync(dataDir);
  });

  const lastCall = (): { args: string[]; options: RunCliOptions } => {
    expect(MockedRunCli).toHaveBeenCalled();
    const calls = MockedRunCli.mock.calls;
    return { args: calls[calls.length - 1][1], options: calls[calls.length - 1][2] };
  };

  describe("runPrompt", () => {
    it("forwards the model override to the CLI arguments and the timeout to the CLI options", async () => {
      const options: PromptOptions = { model: "utility-model", timeoutMs: 12345 };
      const reply = await agent.runPrompt("Estimate this task", options);

      expect(reply).toBe("CLI reply");
      const { args, options: runOptions } = lastCall();
      expect(args.slice(0, 2)).toEqual(["--model", "utility-model"]);
      expect(args[3]).toContain("Estimate this task");
      expect(runOptions.timeout).toBe(12345);
    });

    it("falls back to the actions default model and the prompt timeout", async () => {
      await agent.runPrompt("Another standalone prompt");

      const { args, options } = lastCall();
      expect(args.slice(0, 2)).toEqual(["--model", "actions-default-model"]);
      expect(options.timeout).toBe(600000);
    });

    it("runs without a model argument when no model is configured", async () => {
      const config = new Config();
      config.DATA_DIR = dataDir;
      agent = new TestCliAgent(config, { ...agentActions, defaultModel: "" });
      await agent.runPrompt("No model set");

      const { args } = lastCall();
      expect(args.slice(0, 2)).toEqual(["--model", "auto"]);
    });

    it("labels the usage lines with the prompt purpose", async () => {
      await agent.runPrompt("Estimate this task", {
        purpose: "utility-model evaluation 'Task 1'",
      });

      const messages = baseCliAgentLogInfo.mock.calls.map(
        (call) => call[0] as string,
      );
      expect(messages).toContain(
        "Units before prompt (utility-model evaluation 'Task 1'): unknown",
      );
      expect(messages).toContain(
        "Units after prompt (utility-model evaluation 'Task 1'): unknown",
      );
    });
  });

  describe("performTask", () => {
    it("runs the task in the per-task working directory and states it in the prompt", async () => {
      const notesFile = path.join(dataDir, "tasks", "task-1-Agent.md");
      const taskDir = path.join(dataDir, "tasks", "task-1");
      const options: TaskOptions = { cwd: taskDir, timeoutSeconds: 60 };
      const summary = await agent.performTask(buildTask(), notesFile, options);

      expect(summary).toBe("CLI reply\n\n---\nModel: auto · Duration: 0s");
      const { args, options: runOptions } = lastCall();
      expect(runOptions.cwd).toBe(taskDir);
      expect(args[3]).toContain(`Working directory: ${taskDir}`);
    });

    it("states the no-implied-follow-up rule in the task prompt", async () => {
      const notesFile = path.join(dataDir, "tasks", "task-1-Agent.md");
      await agent.performTask(buildTask(), notesFile);

      const { args } = lastCall();
      expect(args[3]).toContain("Nothing of this session survives after it ends");
      expect(args[3]).toContain("suggestion to create a follow-up Planner task");
    });

    it("falls back to the notes file directory as working directory", async () => {
      const notesFile = path.join(dataDir, "tasks", "task-1-Agent.md");
      await agent.performTask(buildTask(), notesFile);

      const { options } = lastCall();
      expect(options.cwd).toBe(path.dirname(notesFile));
    });

    it("lists the synced skills in the task prompt", async () => {
      const config = new Config();
      config.DATA_DIR = dataDir;
      config.CORE_SKILLS_PATH = path.join(dataDir, "core-skills");
      config.AGENT_CONFIG_REPOSITORY =
        "https://github.com/acme/agent-config.git";
      agent = new TestCliAgent(config, agentActions);
      fse.outputFileSync(
        path.join(dataDir, "agent-config", "skills", "my-skill", "SKILL.md"),
        [
          "---",
          "name: my-skill",
          'description: "Use when testing the prompt."',
          "---",
          "",
          "# My skill",
        ].join("\n"),
      );

      const notesFile = path.join(dataDir, "tasks", "task-1-Agent.md");
      await agent.performTask(buildTask(), notesFile);

      const { args } = lastCall();
      expect(args[3]).toContain(
        "Available skills (read the SKILL.md of the relevant one before starting): 'my-skill — Use when testing the prompt.'",
      );
    });

    it("omits the skills list when no skill is available", async () => {
      const config = new Config();
      config.DATA_DIR = dataDir;
      config.CORE_SKILLS_PATH = path.join(dataDir, "core-skills");
      config.AGENT_CONFIG_REPOSITORY =
        "https://github.com/acme/agent-config.git";
      agent = new TestCliAgent(config, agentActions);

      const notesFile = path.join(dataDir, "tasks", "task-1-Agent.md");
      await agent.performTask(buildTask(), notesFile);

      const { args } = lastCall();
      expect(args[3]).not.toContain("Available skills");
      expect(args[3]).not.toContain("Core skills");
    });

    it("lists the core skills and their location when no config repository is configured", async () => {
      const config = new Config();
      config.DATA_DIR = dataDir;
      const coreSkillsPath = path.join(dataDir, "core-skills");
      config.CORE_SKILLS_PATH = coreSkillsPath;
      agent = new TestCliAgent(config, agentActions);
      fse.outputFileSync(
        path.join(coreSkillsPath, "my-core-skill", "SKILL.md"),
        [
          "---",
          "name: my-core-skill",
          'description: "Use when testing the core prompt."',
          "---",
        ].join("\n"),
      );

      const notesFile = path.join(dataDir, "tasks", "task-1-Agent.md");
      await agent.performTask(buildTask(), notesFile);

      const { args } = lastCall();
      expect(args[3]).toContain(
        `Core skills (shipped with the agent image) are available at: ${coreSkillsPath}.`,
      );
      expect(args[3]).toContain("'my-core-skill — Use when testing the core prompt.'");
    });

    it("lets a synced skill override the core skill with the same name in the task prompt", async () => {
      const config = new Config();
      config.DATA_DIR = dataDir;
      const coreSkillsPath = path.join(dataDir, "core-skills");
      config.CORE_SKILLS_PATH = coreSkillsPath;
      config.AGENT_CONFIG_REPOSITORY =
        "https://github.com/acme/agent-config.git";
      agent = new TestCliAgent(config, agentActions);
      fse.outputFileSync(
        path.join(coreSkillsPath, "shared", "SKILL.md"),
        [
          "---",
          "name: shared",
          'description: "Core description."',
          "---",
        ].join("\n"),
      );
      fse.outputFileSync(
        path.join(dataDir, "agent-config", "skills", "shared", "SKILL.md"),
        [
          "---",
          "name: shared",
          'description: "Synced description."',
          "---",
        ].join("\n"),
      );

      const notesFile = path.join(dataDir, "tasks", "task-1-Agent.md");
      await agent.performTask(buildTask(), notesFile);

      const { args } = lastCall();
      expect(args[3]).toContain("'shared — Synced description.'");
      expect(args[3]).not.toContain("Core description.");
    });

    it("scans the skills directories once across task prompts", async () => {
      const config = new Config();
      config.DATA_DIR = dataDir;
      config.CORE_SKILLS_PATH = path.join(dataDir, "core-skills");
      config.AGENT_CONFIG_REPOSITORY =
        "https://github.com/acme/agent-config.git";
      agent = new TestCliAgent(config, agentActions);
      fse.outputFileSync(
        path.join(config.CORE_SKILLS_PATH, "core-skill", "SKILL.md"),
        ["---", "name: core-skill", 'description: "Core skill."', "---"].join(
          "\n",
        ),
      );
      fse.outputFileSync(
        path.join(dataDir, "agent-config", "skills", "synced-skill", "SKILL.md"),
        [
          "---",
          "name: synced-skill",
          'description: "Synced skill."',
          "---",
        ].join("\n"),
      );
      const skillDirReads = (): number =>
        (fse.readdir as unknown as jest.Mock).mock.calls.filter(
          ([dir]) =>
            String(dir).includes("core-skills") ||
            String(dir).includes("agent-config"),
        ).length;
      const skillFileReads = (): number =>
        (fse.readFile as unknown as jest.Mock).mock.calls.filter(([file]) =>
          String(file).endsWith("SKILL.md"),
        ).length;

      const notesFile = path.join(dataDir, "tasks", "task-1-Agent.md");
      await agent.performTask(buildTask(), notesFile);
      // One directory listing and one SKILL.md read per source (core and
      // synced), despite the prompt listing the core skills twice.
      expect(skillDirReads()).toBe(2);
      expect(skillFileReads()).toBe(2);

      await agent.performTask(buildTask(), notesFile);
      expect(skillDirReads()).toBe(2);
      expect(skillFileReads()).toBe(2);

      const prompts = MockedRunCli.mock.calls
        .map((call) => call[1] as string[])
        .filter((cliArgs) => cliArgs.includes("--prompt"))
        .map((cliArgs) => cliArgs[cliArgs.indexOf("--prompt") + 1] as string);
      expect(prompts).toHaveLength(2);
      const skillsLine = (prompt: string): string =>
        prompt
          .split("\n")
          .find((line) => line.startsWith("Available skills")) ?? "";
      expect(skillsLine(prompts[0])).toContain("'core-skill — Core skill.'");
      expect(skillsLine(prompts[0])).toContain(
        "'synced-skill — Synced skill.'",
      );
      expect(skillsLine(prompts[1])).toBe(skillsLine(prompts[0]));
    });

    it("rethrows a CLI abort as CliAbortedError with the display name", async () => {
      MockedRunCli.mockRejectedValue(new CliAbortedError());

      await expect(
        agent.performTask(buildTask(), path.join(dataDir, "tasks", "task-1-Agent.md")),
      ).rejects.toThrow("Test CLI task execution aborted");
      await expect(
        agent.performTask(buildTask(), path.join(dataDir, "tasks", "task-1-Agent.md")),
      ).rejects.toBeInstanceOf(CliAbortedError);
    });

    it("passes the abort signal of the task to the CLI invocation", async () => {
      const controller = new AbortController();

      await agent.performTask(buildTask(), path.join(dataDir, "tasks", "task-1-Agent.md"), {
        abortSignal: controller.signal,
      });

      const { options } = lastCall();
      expect(options.abortSignal).toBe(controller.signal);
    });

    it("passes the resolved task timeout to the CLI invocation", async () => {
      await agent.performTask(
        buildTask(),
        path.join(dataDir, "tasks", "task-1-Agent.md"),
        { timeoutSeconds: 60 },
      );

      expect(lastCall().options.timeout).toBe(60_000);
    });

    it("caps the CLI timeout by the remaining shared deadline", async () => {
      const nowSpy = jest.spyOn(Date, "now").mockReturnValue(1_000_000);
      try {
        await agent.performTask(
          buildTask(),
          path.join(dataDir, "tasks", "task-1-Agent.md"),
          { timeoutSeconds: 600, deadlineMs: 1_005_000 },
        );

        expect(lastCall().options.timeout).toBe(5_000);
      } finally {
        nowSpy.mockRestore();
      }
    });

    it("does not spawn the CLI when the shared deadline has already passed", async () => {
      const nowSpy = jest.spyOn(Date, "now").mockReturnValue(1_000_000);
      try {
        await expect(
          agent.performTask(
            buildTask(),
            path.join(dataDir, "tasks", "task-1-Agent.md"),
            { timeoutSeconds: 600, deadlineMs: 999_000 },
          ),
        ).rejects.toThrow("Test CLI task execution timed out");
      } finally {
        nowSpy.mockRestore();
      }

      expect(MockedRunCli).not.toHaveBeenCalled();
      expect(
        otelMock.__histograms["session.duration"].record,
      ).toHaveBeenCalledWith(expect.any(Number), {
        agent: "test",
        model: "auto",
        status: "timeout",
        kind: "task",
      });
      const cliRun = otelMock.__spans.find((span) =>
        span.name.endsWith(".cli-run"),
      );
      expect(cliRun?.attributes.outcome).toBe("timeout");
      expect(cliRun?.end).toHaveBeenCalledTimes(1);
    });

    it("rethrows a killed CLI run as CliTimeoutError and records a timeout session", async () => {
      MockedRunCli.mockRejectedValueOnce(
        Object.assign(new Error("killed"), { killed: true }),
      );

      const error = await agent
        .performTask(buildTask(), path.join(dataDir, "tasks", "task-1-Agent.md"), {
          timeoutSeconds: 60,
        })
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(CliTimeoutError);
      expect((error as Error).message).toBe(
        "Test CLI task execution timed out after 60 seconds",
      );
      expect(
        otelMock.__histograms["session.duration"].record,
      ).toHaveBeenCalledWith(expect.any(Number), {
        agent: "test",
        model: "auto",
        status: "timeout",
        kind: "task",
      });
    });

    it("creates prepare, cli-run and collect-reply child spans with outcome attributes", async () => {
      await agent.performTask(
        buildTask(),
        path.join(dataDir, "tasks", "task-1-Agent.md"),
        { model: "task-model" },
      );

      const spans = otelMock.__spans;
      expect(spans.map((span) => span.name)).toEqual([
        "test-client.perform-task",
        "test-client.perform-task.prepare",
        "test-client.perform-task.cli-run",
        "test-client.perform-task.collect-reply",
      ]);
      const root = spans[0];
      for (const stage of ["prepare", "cli-run", "collect-reply"]) {
        const span = spans.find(
          (candidate) => candidate.name === `test-client.perform-task.${stage}`,
        );
        expect(span?.parent).toBe(root);
        expect(span?.end).toHaveBeenCalledTimes(1);
      }
      expect(root?.attributes).toEqual({
        agent: "test",
        model: "task-model",
        timeout_seconds: 3600,
        outcome: "success",
      });
      const cliRun = spans.find((span) => span.name.endsWith(".cli-run"));
      expect(cliRun?.attributes).toEqual({
        agent: "test",
        model: "task-model",
        timeout_seconds: 3600,
        outcome: "success",
      });
      expect(root?.end).toHaveBeenCalledTimes(1);
    });
  });

  describe("model listing cache", () => {
    let listable: ListableTestCliAgent;
    let warn: jest.Mock;

    const listingCalls = (): number =>
      MockedRunCli.mock.calls.filter(
        (call) => (call[1] as string[]).includes("--list-models"),
      ).length;

    beforeEach(() => {
      const config = new Config();
      config.DATA_DIR = dataDir;
      config.CORE_SKILLS_PATH = path.join(dataDir, "core-skills");
      listable = new ListableTestCliAgent(config, agentActions);
      warn = otelMock.__moduleLoggers["cli-agent"].warn;
      warn.mockClear();
    });

    it("lists the models once while the failure is cached", async () => {
      MockedRunCli.mockImplementation(async (_command: string, args: string[]) => {
        if (args.includes("--list-models")) {
          throw new Error("listing boom");
        }
        return { stdout: "CLI reply\n", stderr: "" };
      });

      await expect(listable.listModels()).resolves.toBeNull();
      await expect(listable.listModels()).resolves.toBeNull();

      expect(listingCalls()).toBe(1);
      expect(warn).toHaveBeenCalledTimes(1);
    });

    it("retries the listing after the failure TTL", async () => {
      let now = 1000000;
      const nowSpy = jest.spyOn(Date, "now").mockImplementation(() => now);
      try {
        MockedRunCli.mockImplementation(async (_command: string, args: string[]) => {
          if (args.includes("--list-models")) {
            throw new Error("listing boom");
          }
          return { stdout: "CLI reply\n", stderr: "" };
        });

        await listable.listModels();
        await listable.listModels();
        expect(listingCalls()).toBe(1);

        now += MODEL_LIST_FAILURE_TTL_MS + 1;
        await listable.listModels();
        expect(listingCalls()).toBe(2);
      } finally {
        nowSpy.mockRestore();
      }
    });

    it("dedupes concurrent callers on one listing", async () => {
      MockedRunCli.mockImplementation(async (_command: string, args: string[]) => {
        if (args.includes("--list-models")) {
          await new Promise((resolve) => setTimeout(resolve, 10));
          throw new Error("listing boom");
        }
        return { stdout: "CLI reply\n", stderr: "" };
      });

      await Promise.all([listable.listModels(), listable.listModels()]);

      expect(listingCalls()).toBe(1);
    });

    it("caches a successful listing indefinitely", async () => {
      MockedRunCli.mockImplementation(async (_command: string, args: string[]) => {
        if (args.includes("--list-models")) {
          return { stdout: "Auto\nFlash\n", stderr: "" };
        }
        return { stdout: "CLI reply\n", stderr: "" };
      });

      await expect(listable.listModels()).resolves.toEqual(["Auto", "Flash"]);
      await expect(listable.listModels()).resolves.toEqual(["Auto", "Flash"]);

      expect(listingCalls()).toBe(1);
    });

    it("treats an empty listing as a cached failure", async () => {
      MockedRunCli.mockImplementation(async (_command: string, args: string[]) => {
        if (args.includes("--list-models")) {
          return { stdout: "\n", stderr: "" };
        }
        return { stdout: "CLI reply\n", stderr: "" };
      });

      await expect(listable.listModels()).resolves.toBeNull();
      await expect(listable.listModels()).resolves.toBeNull();

      expect(listingCalls()).toBe(1);
    });

    it("skips the validation for an adapter without a listing", async () => {
      await expect(agent.listModels()).resolves.toBeNull();
      expect(listingCalls()).toBe(0);
      expect(MockedRunCli).not.toHaveBeenCalled();
    });
  });

  describe("usage persistence", () => {
    const writeUsage = (usage: number): Promise<void> =>
      (agent as unknown as { writeUsage: (usage: number) => Promise<void> }).writeUsage(
        usage,
      );

    it("persists and reads back the usage metric", async () => {
      await writeUsage(12.34);
      await expect(agent.readUsage()).resolves.toBe(12.34);
      await expect(agent.usageSummary()).resolves.toBe("Units: 12.34");
    });

    it("keeps the file valid and leaves no temp files behind under concurrent writes", async () => {
      await Promise.all(
        Array.from({ length: 30 }, (_, index) => writeUsage(index + 1)),
      );

      await expect(agent.readUsage()).resolves.toEqual(
        expect.any(Number),
      );
      expect(await agent.readUsage()).toBeGreaterThanOrEqual(1);
      expect(await agent.readUsage()).toBeLessThanOrEqual(30);
      const leftovers = (await fse.readdir(dataDir)).filter((entry) =>
        entry.includes(".tmp"),
      );
      expect(leftovers).toEqual([]);
    });

    it("returns null when no usage has been persisted", async () => {
      await expect(agent.readUsage()).resolves.toBeNull();
    });
  });

  describe("onInvocationSettled", () => {
    it("is called with the invocation arguments when a prompt settles", async () => {
      await agent.runPrompt("Settle this prompt");

      expect(agent.settledCalls).toHaveLength(1);
      expect(agent.settledCalls[0][3]).toContain("Settle this prompt");
    });

    it("is called when a prompt fails", async () => {
      MockedRunCli.mockRejectedValueOnce(new Error("boom"));

      await expect(agent.runPrompt("Failing prompt")).rejects.toThrow(
        "Test CLI prompt failed",
      );
      expect(agent.settledCalls).toHaveLength(1);
      expect(agent.settledCalls[0][3]).toContain("Failing prompt");
    });
  });

  describe("session metrics", () => {
    const notesFile = (): string =>
      path.join(dataDir, "tasks", "task-1-Agent.md");

    it("records the duration of a successful task", async () => {
      await agent.performTask(buildTask(), notesFile(), {
        model: "task-model",
      });

      const durations = otelMock.__histograms["session.duration"].record;
      expect(durations).toHaveBeenCalledTimes(1);
      expect(durations.mock.calls[0][0]).toBeGreaterThanOrEqual(0);
      expect(durations.mock.calls[0][0]).toBeLessThan(10);
      expect(durations.mock.calls[0][1]).toEqual({
        agent: "test",
        model: "task-model",
        status: "success",
        kind: "task",
      });
    });

    it("labels the session with the auto model when none is configured", async () => {
      await agent.performTask(buildTask(), notesFile());

      expect(
        otelMock.__histograms["session.duration"].record,
      ).toHaveBeenCalledWith(expect.any(Number), {
        agent: "test",
        model: "auto",
        status: "success",
        kind: "task",
      });
    });

    it("records an error session and rethrows the failure", async () => {
      MockedRunCli.mockRejectedValueOnce(
        Object.assign(new Error("boom"), { code: 1, killed: false }),
      );

      await expect(agent.performTask(buildTask(), notesFile())).rejects.toThrow(
        "Test CLI task execution failed",
      );

      expect(
        otelMock.__histograms["session.duration"].record,
      ).toHaveBeenCalledWith(expect.any(Number), {
        agent: "test",
        model: "auto",
        status: "error",
        kind: "task",
      });
      const root = otelMock.__spans.find(
        (span) => span.name === "test-client.perform-task",
      );
      expect(root?.attributes.outcome).toBe("error");
    });
  });

  describe("standalone helper invocation", () => {
    it("uses the buildStandalonePromptArgs hook for runPrompt and keeps task args for performTask", async () => {
      const config = new Config();
      config.DATA_DIR = dataDir;
      const leanAgent = new LeanTestCliAgent(config, agentActions);

      await leanAgent.runPrompt("Helper prompt", { model: "helper-model" });
      expect(lastCall().args).toEqual([
        "--standalone",
        "Helper prompt",
        "--lean-model",
        "helper-model",
      ]);

      await leanAgent.performTask(
        buildTask(),
        path.join(dataDir, "tasks", "task-1-Agent.md"),
      );
      const taskArgs = lastCall().args;
      expect(taskArgs.slice(0, 2)).toEqual(["--model", "auto"]);
      expect(taskArgs).not.toContain("--standalone");
    });
  });

  describe("session metrics telemetry", () => {
    const buildAgent = (): SessionTestCliAgent => {
      const config = new Config();
      config.DATA_DIR = dataDir;
      return new SessionTestCliAgent(config, agentActions);
    };
    const usageOutput = (overrides: Record<string, unknown> = {}): string =>
      JSON.stringify({
        result: "OK",
        usage: {
          credits: 2.5,
          costUsd: 0.12,
          inputTokens: 1000,
          outputTokens: 200,
          cacheReadTokens: 100,
          cacheWriteTokens: 50,
          contextTokens: 1150,
          turns: 4,
        },
        ...overrides,
      });

    it("records runPrompt metrics with kind, usage and span attributes", async () => {
      const sessionAgent = buildAgent();
      MockedRunCli.mockResolvedValue({ stdout: usageOutput(), stderr: "" });

      await expect(
        sessionAgent.runPrompt("Utility prompt", {
          model: "utility-model",
          kind: "utility-eval",
          purpose: "utility-model evaluation 'Task 1'",
        }),
      ).resolves.toBe("OK");

      const labels = {
        agent: "test",
        model: "utility-model",
        status: "success",
        kind: "utility-eval",
      };
      expect(
        otelMock.__histograms["session.duration"].record,
      ).toHaveBeenCalledWith(expect.any(Number), labels);
      expect(otelMock.__histograms["session.credits"].record).toHaveBeenCalledWith(
        2.5,
        labels,
      );
      expect(otelMock.__histograms["session.cost_usd"].record).toHaveBeenCalledWith(
        0.12,
        labels,
      );
      expect(
        otelMock.__histograms["session.context_tokens"].record,
      ).toHaveBeenCalledWith(1150, labels);
      expect(otelMock.__histograms["session.turns"].record).toHaveBeenCalledWith(
        4,
        labels,
      );
      const messages = baseCliAgentLogInfo.mock.calls.map(
        (call) => call[0] as string,
      );
      expect(messages).toContain(
        "Test CLI session metrics (utility-eval): status=success credits=2.50 cost_usd=0.12 context_tokens=1150 turns=4",
      );
      const promptSpan = otelMock.__spans.find(
        (span) => span.name === "test-client.run-prompt",
      );
      expect(promptSpan?.attributes).toMatchObject({
        credits: 2.5,
        cost_usd: 0.12,
        context_tokens: 1150,
        turns: 4,
      });
    });

    it("records checkAuthentication metrics as auth-probe with probe usage", async () => {
      const sessionAgent = buildAgent();
      MockedRunCli.mockResolvedValue({ stdout: usageOutput(), stderr: "" });

      await expect(sessionAgent.checkAuthentication()).resolves.toBeUndefined();

      const labels = {
        agent: "test",
        model: "actions-default-model",
        status: "success",
        kind: "auth-probe",
      };
      expect(
        otelMock.__histograms["session.duration"].record,
      ).toHaveBeenCalledWith(expect.any(Number), labels);
      expect(otelMock.__histograms["session.credits"].record).toHaveBeenCalledWith(
        2.5,
        labels,
      );
      const messages = baseCliAgentLogInfo.mock.calls.map(
        (call) => call[0] as string,
      );
      expect(
        messages.some((message) =>
          message.startsWith(
            "Test CLI session metrics (auth-probe): status=success credits=2.50",
          ),
        ),
      ).toBe(true);
    });

    it("records performTask usage, session id and span attributes", async () => {
      const sessionAgent = buildAgent();
      MockedRunCli.mockResolvedValue({
        stdout: usageOutput({
          result: "Done",
          session_id: "sess-extracted",
        }),
        stderr: "",
      });

      const stateFile = path.join(dataDir, "sessions", "task-1.json");
      const summary = await sessionAgent.performTask(
        buildTask(),
        path.join(dataDir, "tasks", "task-1-Agent.md"),
        {
          model: "task-model",
          sessionContinuity: true,
          sessionStateFile: stateFile,
        },
      );

      expect(summary).toContain("Done");
      expect(summary).not.toContain("credits");
      expect(summary).not.toContain("context");
      const labels = {
        agent: "test",
        model: "task-model",
        status: "success",
        kind: "task",
      };
      expect(
        otelMock.__histograms["session.duration"].record,
      ).toHaveBeenCalledWith(expect.any(Number), labels);
      expect(otelMock.__histograms["session.credits"].record).toHaveBeenCalledWith(
        2.5,
        labels,
      );
      expect(otelMock.__histograms["session.cost_usd"].record).toHaveBeenCalledWith(
        0.12,
        labels,
      );
      expect(
        otelMock.__histograms["session.context_tokens"].record,
      ).toHaveBeenCalledWith(1150, labels);
      expect(otelMock.__histograms["session.turns"].record).toHaveBeenCalledWith(
        4,
        labels,
      );
      const messages = baseCliAgentLogInfo.mock.calls.map(
        (call) => call[0] as string,
      );
      expect(
        messages.some((message) =>
          message.startsWith(
            "Test CLI session metrics (task): status=success credits=2.50 cost_usd=0.12 context_tokens=1150 turns=4 session_id=sess-extracted",
          ),
        ),
      ).toBe(true);
      for (const spanName of [
        "test-client.perform-task",
        "test-client.perform-task.cli-run",
      ]) {
        const span = otelMock.__spans.find((candidate) => candidate.name === spanName);
        expect(span?.attributes).toMatchObject({
          credits: 2.5,
          cost_usd: 0.12,
          context_tokens: 1150,
          turns: 4,
          session_id: "sess-extracted",
        });
      }
      expect(await fse.readJson(stateFile)).toEqual({
        test: "sess-extracted",
      });
    });

    it("records failure sessions with no usage values", async () => {
      const sessionAgent = buildAgent();
      MockedRunCli.mockRejectedValueOnce(
        Object.assign(new Error("boom"), { code: 1, killed: false }),
      );

      await expect(
        sessionAgent.performTask(
          buildTask(),
          path.join(dataDir, "tasks", "task-1-Agent.md"),
        ),
      ).rejects.toThrow("Test CLI task execution failed");

      expect(
        otelMock.__histograms["session.duration"].record,
      ).toHaveBeenCalledWith(expect.any(Number), {
        agent: "test",
        model: "auto",
        status: "error",
        kind: "task",
      });
      expect(otelMock.__histograms["session.credits"].record).not.toHaveBeenCalled();
      expect(otelMock.__histograms["session.cost_usd"].record).not.toHaveBeenCalled();
      expect(
        otelMock.__histograms["session.context_tokens"].record,
      ).not.toHaveBeenCalled();
      expect(otelMock.__histograms["session.turns"].record).not.toHaveBeenCalled();
    });
  });

  describe("session continuity", () => {
    const stateFileFor = (taskId: string): string =>
      path.join(dataDir, "sessions", `${taskId}.json`);
    const notesFileFor = (taskId: string): string =>
      path.join(dataDir, "tasks", `${taskId}-Agent.md`);
    const buildAgent = (): SessionTestCliAgent => {
      const config = new Config();
      config.DATA_DIR = dataDir;
      return new SessionTestCliAgent(config, agentActions);
    };
    const sessionArgs = (args: string[]): string[] => {
      const selected: string[] = [];
      for (let index = 0; index < args.length; index++) {
        const arg = args[index];
        if (arg === "--session-id" || arg === "--resume") {
          selected.push(arg, args[index + 1]!);
          index++;
        } else if (arg === "--fork-session") {
          selected.push(arg);
        }
      }
      return selected;
    };

    it("starts a new session with an explicit UUID and persists it per task", async () => {
      const sessionAgent = buildAgent();
      const stateFile = stateFileFor("task-1");
      MockedRunCli.mockResolvedValue({
        stdout: JSON.stringify({ result: "Done" }),
        stderr: "",
      });

      await sessionAgent.performTask(buildTask(), notesFileFor("task-1"), {
        sessionContinuity: true,
        sessionStateFile: stateFile,
      });

      const { args } = lastCall();
      const idIndex = args.indexOf("--session-id");
      expect(idIndex).toBeGreaterThan(0);
      const sessionId = args[idIndex + 1]!;
      expect(sessionId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
      expect(args).not.toContain("--resume");
      expect(await fse.readJson(stateFile)).toEqual({ test: sessionId });
      const messages = baseCliAgentLogInfo.mock.calls.map(
        (call) => call[0] as string,
      );
      expect(messages).toContain(
        `Test CLI session continuity: new session '${sessionId}'`,
      );
      expect(messages).toContain(`Test CLI session new: ${sessionId}`);
    });

    it("resumes the persisted session id for the agent", async () => {
      const sessionAgent = buildAgent();
      const stateFile = stateFileFor("task-1");
      await fse.outputJson(stateFile, { test: "persisted-id", other: "other-id" });
      MockedRunCli.mockResolvedValue({
        stdout: JSON.stringify({ result: "Done" }),
        stderr: "",
      });

      await sessionAgent.performTask(buildTask(), notesFileFor("task-1"), {
        sessionContinuity: true,
        sessionStateFile: stateFile,
        resumeSession: true,
      });

      const { args } = lastCall();
      expect(sessionArgs(args)).toEqual(["--resume", "persisted-id"]);
      expect(args).not.toContain("--fork-session");
      expect(args).not.toContain("--session-id");
      // The other agent entry is preserved and the resumed id stays persisted.
      expect(await fse.readJson(stateFile)).toEqual({
        test: "persisted-id",
        other: "other-id",
      });
    });

    it("forks the persisted session and stores the extracted fork id", async () => {
      const sessionAgent = buildAgent();
      const stateFile = stateFileFor("task-1");
      await fse.outputJson(stateFile, { test: "persisted-id" });
      MockedRunCli.mockResolvedValue({
        stdout: JSON.stringify({
          result: "Done",
          session_id: "forked-id",
        }),
        stderr: "",
      });

      await sessionAgent.performTask(buildTask(), notesFileFor("task-1"), {
        sessionContinuity: true,
        sessionStateFile: stateFile,
        resumeSession: true,
        forkSession: true,
      });

      const { args } = lastCall();
      expect(sessionArgs(args)).toEqual([
        "--resume",
        "persisted-id",
        "--fork-session",
      ]);
      expect(await fse.readJson(stateFile)).toEqual({ test: "forked-id" });
    });

    it("starts a fresh session when resume is requested without a persisted id", async () => {
      const sessionAgent = buildAgent();
      const stateFile = stateFileFor("task-1");
      MockedRunCli.mockResolvedValue({
        stdout: JSON.stringify({ result: "Done" }),
        stderr: "",
      });

      await sessionAgent.performTask(buildTask(), notesFileFor("task-1"), {
        sessionContinuity: true,
        sessionStateFile: stateFile,
        resumeSession: true,
        forkSession: true,
      });

      const { args } = lastCall();
      expect(args).toContain("--session-id");
      expect(args).not.toContain("--resume");
      expect(args).not.toContain("--fork-session");
    });

    it("treats a corrupt state file as empty and starts a fresh session", async () => {
      const sessionAgent = buildAgent();
      const stateFile = stateFileFor("task-1");
      await fse.outputFile(stateFile, "{not json");
      MockedRunCli.mockResolvedValue({
        stdout: JSON.stringify({ result: "Done" }),
        stderr: "",
      });

      await sessionAgent.performTask(buildTask(), notesFileFor("task-1"), {
        sessionContinuity: true,
        sessionStateFile: stateFile,
        resumeSession: true,
      });

      expect(lastCall().args).toContain("--session-id");
      expect(await fse.readJson(stateFile)).toEqual({
        test: expect.any(String),
      });
    });

    it("is a no-op for an adapter without session support", async () => {
      const stateFile = stateFileFor("task-1");
      await fse.outputJson(stateFile, { test: "persisted-id" });
      MockedRunCli.mockResolvedValue({ stdout: "CLI reply\n", stderr: "" });

      baseCliAgentLogInfo.mockClear();
      await agent.performTask(buildTask(), notesFileFor("task-1"), {
        sessionContinuity: true,
        sessionStateFile: stateFile,
        resumeSession: true,
        forkSession: true,
      });

      const { args } = lastCall();
      expect(sessionArgs(args)).toEqual([]);
      expect(await fse.readJson(stateFile)).toEqual({ test: "persisted-id" });
      const messages = baseCliAgentLogInfo.mock.calls.map(
        (call) => call[0] as string,
      );
      expect(messages.some((message) => message.includes("session continuity"))).toBe(
        false,
      );
    });

    it("keeps separate session state files per task", async () => {
      const sessionAgent = buildAgent();
      const stateFile1 = stateFileFor("task-1");
      const stateFile2 = stateFileFor("task-2");
      await fse.outputJson(stateFile1, { test: "session-1" });
      await fse.outputJson(stateFile2, { test: "session-2" });
      MockedRunCli.mockResolvedValue({
        stdout: JSON.stringify({ result: "Done" }),
        stderr: "",
      });

      await sessionAgent.performTask(buildTask(), notesFileFor("task-1"), {
        sessionContinuity: true,
        sessionStateFile: stateFile1,
        resumeSession: true,
      });
      expect(sessionArgs(lastCall().args)).toEqual(["--resume", "session-1"]);

      await sessionAgent.performTask(buildTask(), notesFileFor("task-2"), {
        sessionContinuity: true,
        sessionStateFile: stateFile2,
        resumeSession: true,
      });
      expect(sessionArgs(lastCall().args)).toEqual(["--resume", "session-2"]);
    });

    it("retries once with a fresh session when resuming fails", async () => {
      const sessionAgent = buildAgent();
      const stateFile = stateFileFor("task-1");
      await fse.outputJson(stateFile, { test: "persisted-id" });
      MockedRunCli.mockRejectedValueOnce(new Error("resume failed"))
        .mockResolvedValueOnce({
          stdout: JSON.stringify({ result: "Done" }),
          stderr: "",
        });

      const summary = await sessionAgent.performTask(
        buildTask(),
        notesFileFor("task-1"),
        {
          sessionContinuity: true,
          sessionStateFile: stateFile,
          resumeSession: true,
        },
      );

      expect(summary).toContain("Done");
      expect(MockedRunCli).toHaveBeenCalledTimes(2);
      const firstArgs = MockedRunCli.mock.calls[0]![1] as string[];
      const secondArgs = MockedRunCli.mock.calls[1]![1] as string[];
      expect(sessionArgs(firstArgs)).toEqual(["--resume", "persisted-id"]);
      expect(secondArgs).toContain("--session-id");
      expect(secondArgs).not.toContain("--resume");
      const newId = secondArgs[secondArgs.indexOf("--session-id") + 1]!;
      expect(await fse.readJson(stateFile)).toEqual({ test: newId });
      const warnings = moduleLoggers["cli-agent"].warn.mock.calls.map(
        (call) => call[0] as string,
      );
      expect(
        warnings.some(
          (message) =>
            message.includes("session resume 'persisted-id' failed") &&
            message.includes("retrying with a fresh session"),
        ),
      ).toBe(true);
      // Both invocations settled (the failed resume and the fresh retry).
      expect(sessionAgent.settledCalls).toHaveLength(2);
    });

    it("does not retry a fresh-session failure", async () => {
      const sessionAgent = buildAgent();
      const stateFile = stateFileFor("task-1");
      MockedRunCli.mockRejectedValue(new Error("fresh failed"));

      await expect(
        sessionAgent.performTask(buildTask(), notesFileFor("task-1"), {
          sessionContinuity: true,
          sessionStateFile: stateFile,
        }),
      ).rejects.toThrow("Test CLI task execution failed");
      expect(MockedRunCli).toHaveBeenCalledTimes(1);
    });

    it("does not persist a fresh session id when the adapter cannot force one", async () => {
      class ThreadIdTestCliAgent extends SessionTestCliAgent {
        protected buildSessionArgs(
          mode: "new" | "resume" | "fork",
          id: string,
        ): string[] | null {
          if (mode === "new") return null;
          return super.buildSessionArgs(mode, id);
        }
      }
      const config = new Config();
      config.DATA_DIR = dataDir;
      const threadAgent = new ThreadIdTestCliAgent(config, agentActions);
      const stateFile = stateFileFor("task-1");
      MockedRunCli.mockResolvedValue({
        stdout: JSON.stringify({ result: "Done" }),
        stderr: "",
      });

      await threadAgent.performTask(buildTask(), notesFileFor("task-1"), {
        sessionContinuity: true,
        sessionStateFile: stateFile,
      });

      expect(lastCall().args).not.toContain("--session-id");
      await expect(fse.pathExists(stateFile)).resolves.toBe(false);

      // When the CLI reports its own session id, it is persisted.
      MockedRunCli.mockResolvedValue({
        stdout: JSON.stringify({ result: "Done", session_id: "thread-1" }),
        stderr: "",
      });
      await threadAgent.performTask(buildTask(), notesFileFor("task-2"), {
        sessionContinuity: true,
        sessionStateFile: stateFile,
      });
      expect(await fse.readJson(stateFile)).toEqual({ test: "thread-1" });
    });
  });

  describe("resolveTaskTimeoutSeconds", () => {
    const withTimeout = (timeout: number): Config => {
      const config = new Config();
      config.TASK_TIMEOUT = timeout;
      return config;
    };

    it("resolves the action timeout, then the actions default, then TASK_TIMEOUT", () => {
      expect(
        resolveTaskTimeoutSeconds(
          withTimeout(1800),
          { ...agentActions, defaultTimeout: 7200 },
          { timeout: 60 },
        ),
      ).toBe(60);
      expect(
        resolveTaskTimeoutSeconds(
          withTimeout(1800),
          { ...agentActions, defaultTimeout: 7200 },
          { timeout: null },
        ),
      ).toBe(7200);
      expect(
        resolveTaskTimeoutSeconds(
          withTimeout(1800),
          { ...agentActions, defaultTimeout: null },
          null,
        ),
      ).toBe(1800);
    });

    it("falls back to the built-in default when no configured value is valid", () => {
      expect(
        resolveTaskTimeoutSeconds(
          withTimeout(0),
          { ...agentActions, defaultTimeout: null },
          { timeout: null },
        ),
      ).toBe(3600);
      expect(
        resolveTaskTimeoutSeconds(
          withTimeout(1800),
          { ...agentActions, defaultTimeout: 7200 },
          { timeout: 2147484 },
        ),
      ).toBe(7200);
    });
  });

  describe("model resolution", () => {
    it("resolves the model with the task description taking priority", () => {
      const task = buildTask();
      expect(resolveModel(task, "default-model")).toEqual({
        model: "default-model",
        source: "default",
      });
      expect(
        resolveModel({ ...task, description: "agent-model: task-model" }, "default-model"),
      ).toEqual({ model: "task-model", source: "task description" });
      expect(resolveModel({ ...task, description: "qoder-model: legacy-model" }, "")).toEqual({
        model: "legacy-model",
        source: "task description",
      });
      expect(resolveModel({ ...task, description: "" }, "")).toBeNull();
    });

    it("extracts the task model from the description", () => {
      expect(extractTaskModel("agent-model: m1\nrest")).toBe("m1");
      expect(extractTaskModel("qoder-model: m2")).toBe("m2");
      expect(extractTaskModel("nothing")).toBeNull();
    });
  });
});
