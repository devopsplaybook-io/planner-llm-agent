import { execFile } from "child_process";
import * as fse from "fs-extra";
import * as os from "os";
import * as path from "path";
import { QoderClient } from "./QoderClient";
import { MODEL_LIST_FAILURE_TTL_MS } from "./BaseCliAgent";
import { Config } from "../Config";

// The shared logger is created inside the factory because the mocked
// module is first required during the import evaluation, before any
// declaration of this file has run; it is retrieved with requireMock below.
jest.mock("../OTelContext", () => {
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  return {
    __logger: logger,
    OTelTracer: jest.fn(() => ({
      startSpan: jest.fn(() => ({
        end: jest.fn(),
        setAttribute: jest.fn(),
        recordException: jest.fn(),
      })),
    })),
    OTelLogger: jest.fn(() => ({
      createModuleLogger: jest.fn(() => logger),
    })),
  };
});

const mockLogger = (
  jest.requireMock("../OTelContext") as {
    __logger: { info: jest.Mock; warn: jest.Mock; error: jest.Mock };
  }
).__logger;

jest.mock("child_process", () => ({
  execFile: jest.fn(),
}));

const mockExecFile = execFile as unknown as jest.Mock;

// CLI stub answering the model listing separately from the other calls.
const respondToCli = (taskStdout: string, modelList: string) => {
  mockExecFile.mockImplementation(
    (
      _command: string,
      args: string[],
      _options: unknown,
      callback: (error: Error | null, stdout: string, stderr: string) => void,
    ) => {
      if (args.includes("--list-models")) {
        callback(null, modelList, "");
        return;
      }
      callback(null, taskStdout, "");
    },
  );
};

// The CLI call carrying the task prompt (the model listing is a separate call).
const promptArgs = (): string[] => {
  const call = mockExecFile.mock.calls.find((call) =>
    (call[1] as string[]).includes("-p"),
  );
  if (!call) {
    throw new Error("No task prompt call recorded");
  }
  return call[1] as string[];
};

describe("QoderClient", () => {
  const originalEnv = process.env;
  let config: Config;

  beforeEach(() => {
    delete process.env.QODER_CLI;
    config = new Config();
    config.QODER_CLI = "qoder";
    config.DATA_DIR = path.join(os.tmpdir(), "qoder-spec", "data");
    mockExecFile.mockReset();
    mockLogger.info.mockClear();
    mockLogger.warn.mockClear();
    mockLogger.error.mockClear();
  });

  afterEach(() => {
    process.env = originalEnv;
    fse.removeSync(path.join(os.tmpdir(), "qoder-spec"));
  });

  // Drives a CLI run to its process-group timeout under the fake clock: the
  // fake CLI spawns (pid 4242) once the run's preparatory awaits settle, the
  // timeout signals the process group and the CLI exits afterwards. Asserts
  // the group kill and the timeout error reported by the client.
  const expectGroupKillAtTimeout = async (
    run: () => Promise<unknown>,
    timeoutMs: number,
    expectedMessage: string,
  ): Promise<void> => {
    const killSpy = jest.spyOn(process, "kill").mockImplementation(() => true);
    jest.useFakeTimers();
    try {
      let execCallback: (
        error: Error | null,
        stdout: string,
        stderr: string,
      ) => void = () => undefined;
      mockExecFile.mockImplementation(
        (
          _command: string,
          _args: string[],
          _options: unknown,
          callback: (error: Error | null, stdout: string, stderr: string) => void,
        ) => {
          execCallback = callback;
          return { pid: 4242 };
        },
      );

      const promise = run();
      // Pump the event loop until the CLI spawns: the preparatory awaits of
      // the run (file cleanup, usage read) are real file I/O and need real
      // event-loop turns to settle, which a fake-clock advance alone does
      // not always grant on a loaded runner.
      const realSetTimeout = jest.requireActual("timers").setTimeout;
      for (let i = 0; i < 500 && mockExecFile.mock.calls.length === 0; i++) {
        await jest.advanceTimersByTimeAsync(10);
        await new Promise((resolve) => realSetTimeout(resolve, 1));
      }
      expect(mockExecFile).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(timeoutMs);
      expect(killSpy).toHaveBeenCalledWith(-4242, "SIGTERM");
      execCallback(null, "", "");
      await expect(promise).rejects.toThrow(expectedMessage);
    } finally {
      jest.useRealTimers();
      killSpy.mockRestore();
    }
  };

  it("should run a headless prompt to verify authentication", async () => {
    mockExecFile.mockImplementation(
      (
        _command: string,
        _args: string[],
        _options: unknown,
        callback: (error: Error | null, stdout: string, stderr: string) => void,
      ) =>
        callback(
          null,
          JSON.stringify({ response: "OK", stats: { total: 1 } }),
          "",
        ),
    );

    const client = new QoderClient(config);
    await expect(client.checkAuthentication()).resolves.toBeUndefined();

    expect(mockExecFile).toHaveBeenCalledTimes(1);
    const [command, args, options] = mockExecFile.mock.calls[0];
    expect(command).toBe("qoder");
    expect(args).toEqual([
      "-p",
      "Reply with exactly: OK",
      "--output-format",
      "json",
      "--tools",
      "",
      "--strict-mcp-config",
      "--no-session-persistence",
      "--system-prompt",
      "You are a concise assistant. Answer the user's request directly without using tools.",
    ]);
    expect(options).toMatchObject({ detached: true });
  });

  it("should kill the authentication probe process group at the timeout", async () => {
    const killSpy = jest.spyOn(process, "kill").mockImplementation(() => true);
    jest.useFakeTimers();
    try {
      let execCallback: (
        error: Error | null,
        stdout: string,
        stderr: string,
      ) => void = () => undefined;
      mockExecFile.mockImplementation(
        (
          _command: string,
          _args: string[],
          _options: unknown,
          callback: (error: Error | null, stdout: string, stderr: string) => void,
        ) => {
          execCallback = callback;
          return { pid: 4242 };
        },
      );

      const client = new QoderClient(config);
      const probePromise = client.checkAuthentication();
      jest.advanceTimersByTime(120000);
      expect(killSpy).toHaveBeenCalledWith(-4242, "SIGTERM");
      // The CLI exits after the group kill: the probe is reported as timed out.
      execCallback(null, "", "");
      await expect(probePromise).rejects.toThrow(
        "Qoder authentication check timed out after 120 seconds",
      );
    } finally {
      jest.useRealTimers();
      killSpy.mockRestore();
    }
  });

  it("should use the default model for the authentication probe", async () => {
    mockExecFile.mockImplementation(
      (
        _command: string,
        _args: string[],
        _options: unknown,
        callback: (error: Error | null, stdout: string, stderr: string) => void,
      ) => callback(null, JSON.stringify({ response: "OK" }), ""),
    );

    const client = new QoderClient(config, {
      defaultModel: "claude-sonnet-4-5",
      defaultTimeout: null,
      actions: [],
    });
    await expect(client.checkAuthentication()).resolves.toBeUndefined();

    const [, args] = mockExecFile.mock.calls[0];
    expect(args).toEqual([
      "-p",
      "Reply with exactly: OK",
      "--model",
      "claude-sonnet-4-5",
      "--output-format",
      "json",
      "--tools",
      "",
      "--strict-mcp-config",
      "--no-session-persistence",
      "--system-prompt",
      "You are a concise assistant. Answer the user's request directly without using tools.",
    ]);
  });

  it("should capture the account credits from the authentication probe", async () => {
    mockExecFile.mockImplementation(
      (
        _command: string,
        _args: string[],
        _options: unknown,
        callback: (error: Error | null, stdout: string, stderr: string) => void,
      ) =>
        callback(
          null,
          JSON.stringify({ response: "OK", total_credits: 16.41 }),
          "",
        ),
    );

    const client = new QoderClient(config);
    await expect(client.checkAuthentication()).resolves.toBeUndefined();

    const creditsFile = path.join(
      os.tmpdir(),
      "qoder-spec",
      "data",
      "qoder-credits.json",
    );
    expect(await fse.readJson(creditsFile)).toEqual({ credits: 16.41 });
  });

  it("should fail authentication when the probe reply is missing", async () => {
    mockExecFile.mockImplementation(
      (
        _command: string,
        _args: string[],
        _options: unknown,
        callback: (error: Error | null, stdout: string, stderr: string) => void,
      ) => callback(null, "", ""),
    );

    const client = new QoderClient(config);
    await expect(client.checkAuthentication()).rejects.toThrow(
      "Qoder authentication probe did not return the expected reply. CLI output:\n(no output)",
    );
  });

  it("should include the CLI output when authentication fails", async () => {
    mockExecFile.mockImplementation(
      (
        _command: string,
        _args: string[],
        _options: unknown,
        callback: (error: Error | null, stdout: string, stderr: string) => void,
      ) =>
        callback(
          Object.assign(new Error("Command failed"), {
            code: 1,
            killed: false,
            stderr:
              "DeprecationWarning: something\n    at someStackFrame\nNot logged in · Please run /login",
            stdout: "",
          }),
          "",
          "",
        ),
    );

    const client = new QoderClient(config);
    await expect(client.checkAuthentication()).rejects.toThrow(
      "Qoder authentication check failed:\nNot logged in · Please run /login",
    );
  });

  it("should report a clear error when the CLI is not installed", async () => {
    mockExecFile.mockImplementation(
      (
        _command: string,
        _args: string[],
        _options: unknown,
        callback: (error: Error | null, stdout: string, stderr: string) => void,
      ) =>
        callback(
          Object.assign(new Error("spawn qoder ENOENT"), { code: "ENOENT" }),
          "",
          "",
        ),
    );

    const client = new QoderClient(config);
    await expect(client.checkAuthentication()).rejects.toThrow(
      "Qoder CLI 'qoder' not found in PATH",
    );
  });

  it("should read the task summary from the file written by qoder", async () => {
    const taskDir = path.join(os.tmpdir(), "qoder-spec");
    const notesFile = path.join(taskDir, "task-1-Agent.md");
    const summaryFile = path.join(taskDir, "task-1-Agent-Summary.md");
    await fse.ensureDir(taskDir);
    mockExecFile.mockImplementation(
      (
        _command: string,
        _args: string[],
        _options: unknown,
        callback: (error: Error | null, stdout: string, stderr: string) => void,
      ) => {
        fse.writeFileSync(summaryFile, "  Implemented the feature  \n");
        callback(null, "", "");
      },
    );

    const client = new QoderClient(config);
    const summary = await client.performTask(
      {
        id: "task-1",
        projectId: "project-1",
        title: "Implement feature",
        status: "To Do",
        priority: "medium",
        dateUpdated: "",
        description: "Add a feature",
        comments: [],
        attachments: [],
      },
      notesFile,
    );

    expect(summary).toBe(
      "Implemented the feature\n\n---\nModel: auto · Duration: 0s",
    );
    expect(mockExecFile).toHaveBeenCalledTimes(1);
    const [command, args, options] = mockExecFile.mock.calls[0];
    expect(command).toBe("qoder");
    expect(args[0]).toBe("-p");
    expect(String(args[1])).toContain(`Task documentation file: ${notesFile}`);
    expect(String(args[1])).toContain(`to the file: ${summaryFile}`);
    expect(args.slice(2)).toEqual([
      "--output-format",
      "json",
      "--permission-mode",
      "bypass_permissions",
    ]);
    expect(options).toMatchObject({
      detached: true,
      cwd: taskDir,
    });
    expect(await fse.pathExists(summaryFile)).toBe(false);
  });

  it("should run the task with the configured timeout", async () => {
    config.TASK_TIMEOUT = 7200;
    const taskDir = path.join(os.tmpdir(), "qoder-spec");
    const notesFile = path.join(taskDir, "task-1-Agent.md");
    await fse.ensureDir(taskDir);

    const client = new QoderClient(config);
    await expectGroupKillAtTimeout(
      () =>
        client.performTask(
          {
            id: "task-1",
            projectId: "project-1",
            title: "Implement feature",
            status: "To Do",
            priority: "medium",
            dateUpdated: "",
            description: "Add a feature",
            comments: [],
            attachments: [],
          },
          notesFile,
        ),
      7200000,
      "Qoder task execution timed out after 7200 seconds",
    );
  });

  it("should run the task with the timeout of the task options", async () => {
    config.TASK_TIMEOUT = 7200;
    const taskDir = path.join(os.tmpdir(), "qoder-spec");
    const notesFile = path.join(taskDir, "task-1-Agent.md");
    await fse.ensureDir(taskDir);

    const client = new QoderClient(config);
    await expectGroupKillAtTimeout(
      () =>
        client.performTask(
          {
            id: "task-1",
            projectId: "project-1",
            title: "Implement feature",
            status: "To Do",
            priority: "medium",
            dateUpdated: "",
            description: "Add a feature",
            comments: [],
            attachments: [],
          },
          notesFile,
          { timeoutSeconds: 1800 },
        ),
      1800000,
      "Qoder task execution timed out after 1800 seconds",
    );
  });

  it("should spawn the CLI detached for the task execution", async () => {
    const taskDir = path.join(os.tmpdir(), "qoder-spec");
    const notesFile = path.join(taskDir, "task-1-Agent.md");
    await fse.ensureDir(taskDir);
    mockExecFile.mockImplementation(
      (
        _command: string,
        _args: string[],
        _options: unknown,
        callback: (error: Error | null, stdout: string, stderr: string) => void,
      ) => callback(null, JSON.stringify({ result: "Done" }), ""),
    );

    const client = new QoderClient(config);
    await client.performTask(
      {
        id: "task-1",
        projectId: "project-1",
        title: "Implement feature",
        status: "To Do",
        priority: "medium",
        dateUpdated: "",
        description: "Add a feature",
        comments: [],
        attachments: [],
      },
      notesFile,
    );

    const [, , options] = mockExecFile.mock.calls[0];
    expect(options).toMatchObject({ detached: true });
  });

  it("should document the organization token variables in the task prompt", async () => {
    config.GITHUB_TOKENS =
      "my-org=github_pat_aaaaaaaaaaaaaaaaaaaa,other-org=github_pat_bbbbbbbbbbbbbbbbbbbb";
    mockExecFile.mockImplementation(
      (
        _command: string,
        _args: string[],
        _options: unknown,
        callback: (error: Error | null, stdout: string, stderr: string) => void,
      ) => callback(null, JSON.stringify({ result: "Done" }), ""),
    );

    const client = new QoderClient(config);
    await client.performTask(
      {
        id: "task-1",
        projectId: "project-1",
        title: "Implement feature",
        status: "To Do",
        priority: "medium",
        dateUpdated: "",
        description: "Add a feature",
        comments: [],
        attachments: [],
      },
      path.join(os.tmpdir(), "qoder-spec", "task-1-Agent.md"),
    );

    const [, args] = mockExecFile.mock.calls[0];
    const prompt = String(args[1]);
    expect(prompt).toContain('GH_TOKEN="$GH_TOKEN_MY_ORG" gh pr create');
    expect(prompt).toContain(
      "my-org -> GH_TOKEN_MY_ORG, other-org -> GH_TOKEN_OTHER_ORG",
    );
  });

  it("should not document organization token variables when none are configured", async () => {
    mockExecFile.mockImplementation(
      (
        _command: string,
        _args: string[],
        _options: unknown,
        callback: (error: Error | null, stdout: string, stderr: string) => void,
      ) => callback(null, JSON.stringify({ result: "Done" }), ""),
    );

    const client = new QoderClient(config);
    await client.performTask(
      {
        id: "task-1",
        projectId: "project-1",
        title: "Implement feature",
        status: "To Do",
        priority: "medium",
        dateUpdated: "",
        description: "Add a feature",
        comments: [],
        attachments: [],
      },
      path.join(os.tmpdir(), "qoder-spec", "task-1-Agent.md"),
    );

    const [, args] = mockExecFile.mock.calls[0];
    expect(String(args[1])).not.toContain("GH_TOKEN_");
  });

  it("should fall back to the json response when qoder does not write a summary file", async () => {
    mockExecFile.mockImplementation(
      (
        _command: string,
        _args: string[],
        _options: unknown,
        callback: (error: Error | null, stdout: string, stderr: string) => void,
      ) =>
        callback(
          null,
          JSON.stringify({
            response: "  Implemented the feature  ",
            stats: { total: 1 },
          }),
          "",
        ),
    );

    const client = new QoderClient(config);
    const summary = await client.performTask(
      {
        id: "task-1",
        projectId: "project-1",
        title: "Implement feature",
        status: "To Do",
        priority: "medium",
        dateUpdated: "",
        description: "Add a feature",
        comments: [],
        attachments: [],
      },
      path.join(os.tmpdir(), "qoder-spec", "task-1-Agent.md"),
    );

    expect(summary).toBe(
      "Implemented the feature\n\n---\nModel: auto · Duration: 0s",
    );
  });

  it("should run the task with the model requested in the task description", async () => {
    respondToCli(
      JSON.stringify({ result: "Done" }),
      "MODEL\nAuto\nclaude-opus-4-1\n",
    );

    const client = new QoderClient(config);
    await client.performTask(
      {
        id: "task-1",
        projectId: "project-1",
        title: "Implement feature",
        status: "To Do",
        priority: "medium",
        dateUpdated: "",
        description: "Add a feature\nqoder-model: claude-opus-4-1\n",
        comments: [],
        attachments: [],
      },
      path.join(os.tmpdir(), "qoder-spec", "task-1-Agent.md"),
    );

    const args = promptArgs();
    expect(args.slice(-6)).toEqual([
      "--model",
      "claude-opus-4-1",
      "--output-format",
      "json",
      "--permission-mode",
      "bypass_permissions",
    ]);
  });

  it("should run the task with the model requested with a generic agent-model line", async () => {
    respondToCli(
      JSON.stringify({ result: "Done" }),
      "MODEL\nAuto\nclaude-opus-4-1\n",
    );

    const client = new QoderClient(config);
    await client.performTask(
      {
        id: "task-1",
        projectId: "project-1",
        title: "Implement feature",
        status: "To Do",
        priority: "medium",
        dateUpdated: "",
        description: "Add a feature\nagent-model: claude-opus-4-1\n",
        comments: [],
        attachments: [],
      },
      path.join(os.tmpdir(), "qoder-spec", "task-1-Agent.md"),
    );

    const args = promptArgs();
    expect(args.slice(-6)).toEqual([
      "--model",
      "claude-opus-4-1",
      "--output-format",
      "json",
      "--permission-mode",
      "bypass_permissions",
    ]);
  });

  it("should run the task with the default model when the description has no request", async () => {
    respondToCli(
      JSON.stringify({ result: "Done" }),
      "MODEL\nAuto\nclaude-sonnet-4-5\n",
    );

    const client = new QoderClient(config);
    await client.performTask(
      {
        id: "task-1",
        projectId: "project-1",
        title: "Implement feature",
        status: "To Do",
        priority: "medium",
        dateUpdated: "",
        description: "Add a feature",
        comments: [],
        attachments: [],
      },
      path.join(os.tmpdir(), "qoder-spec", "task-1-Agent.md"),
      // The agent passes the actions default model in the task options.
      { model: "claude-sonnet-4-5" },
    );

    const args = promptArgs();
    expect(args.slice(-6)).toEqual([
      "--model",
      "claude-sonnet-4-5",
      "--output-format",
      "json",
      "--permission-mode",
      "bypass_permissions",
    ]);
  });

  it("should prioritize the task description model over the default model", async () => {
    respondToCli(
      JSON.stringify({ result: "Done" }),
      "MODEL\nAuto\nclaude-sonnet-4-5\nclaude-opus-4-1\n",
    );

    const client = new QoderClient(config);
    await client.performTask(
      {
        id: "task-1",
        projectId: "project-1",
        title: "Implement feature",
        status: "To Do",
        priority: "medium",
        dateUpdated: "",
        description: "Add a feature\nQoder-Model: claude-opus-4-1",
        comments: [],
        attachments: [],
      },
      path.join(os.tmpdir(), "qoder-spec", "task-1-Agent.md"),
      // The agent passes the actions default model in the task options.
      { model: "claude-sonnet-4-5" },
    );

    const args = promptArgs();
    expect(args.slice(-6)).toEqual([
      "--model",
      "claude-opus-4-1",
      "--output-format",
      "json",
      "--permission-mode",
      "bypass_permissions",
    ]);
  });

  it("should prepend the action instruction to the task prompt", async () => {
    mockExecFile.mockImplementation(
      (
        _command: string,
        _args: string[],
        _options: unknown,
        callback: (error: Error | null, stdout: string, stderr: string) => void,
      ) => callback(null, JSON.stringify({ result: "Done" }), ""),
    );

    const client = new QoderClient(config);
    await client.performTask(
      {
        id: "task-1",
        projectId: "project-1",
        title: "Implement feature",
        status: "To Do",
        priority: "medium",
        dateUpdated: "",
        description: "Add a feature",
        comments: [],
        attachments: [],
      },
      path.join(os.tmpdir(), "qoder-spec", "task-1-Agent.md"),
      { instruction: "Follow the coding guidelines" },
    );

    const [, args] = mockExecFile.mock.calls[0];
    const prompt = String(args[1]);
    expect(prompt.indexOf("Follow the coding guidelines")).toBeGreaterThan(
      prompt.indexOf("You are an autonomous agent"),
    );
    expect(prompt.indexOf("Follow the coding guidelines")).toBeLessThan(
      prompt.indexOf("Task documentation file:"),
    );
  });

  it("should not mention an instruction when the action has none", async () => {
    respondToCli(
      JSON.stringify({ result: "Done" }),
      "MODEL\nAuto\naction-model\n",
    );

    const client = new QoderClient(config);
    await client.performTask(
      {
        id: "task-1",
        projectId: "project-1",
        title: "Implement feature",
        status: "To Do",
        priority: "medium",
        dateUpdated: "",
        description: "Add a feature",
        comments: [],
        attachments: [],
      },
      path.join(os.tmpdir(), "qoder-spec", "task-1-Agent.md"),
      { model: "action-model" },
    );

    expect(String(promptArgs()[1])).not.toContain("Instructions for this task");
  });

  it("should run the task with the model of the action", async () => {
    respondToCli(
      JSON.stringify({ result: "Done" }),
      "MODEL\nAuto\naction-model\n",
    );

    const client = new QoderClient(config);
    await client.performTask(
      {
        id: "task-1",
        projectId: "project-1",
        title: "Implement feature",
        status: "To Do",
        priority: "medium",
        dateUpdated: "",
        description: "Add a feature",
        comments: [],
        attachments: [],
      },
      path.join(os.tmpdir(), "qoder-spec", "task-1-Agent.md"),
      { model: "action-model" },
    );

    const args = promptArgs();
    expect(args.slice(-6)).toEqual([
      "--model",
      "action-model",
      "--output-format",
      "json",
      "--permission-mode",
      "bypass_permissions",
    ]);
  });

  it("should warn when the task model is not available to the account", async () => {
    respondToCli(
      JSON.stringify({ result: "Done" }),
      "MODEL\nAuto\nDeepSeek-Flash\n",
    );

    const client = new QoderClient(config);
    await client.performTask(
      {
        id: "task-1",
        projectId: "project-1",
        title: "Implement feature",
        status: "To Do",
        priority: "medium",
        dateUpdated: "",
        description: "Add a feature\nqoder-model: claude-opus-4-1\n",
        comments: [],
        attachments: [],
      },
      path.join(os.tmpdir(), "qoder-spec", "task-1-Agent.md"),
    );

    expect(mockLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        "Task model 'claude-opus-4-1' is not available to this Qoder account",
      ),
    );
    expect(mockLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining("DeepSeek-Flash"),
    );
  });

  it("should not warn when the task model is available to the account", async () => {
    respondToCli(
      JSON.stringify({ result: "Done" }),
      "MODEL\nAuto\nclaude-opus-4-1\n",
    );

    const client = new QoderClient(config);
    await client.performTask(
      {
        id: "task-1",
        projectId: "project-1",
        title: "Implement feature",
        status: "To Do",
        priority: "medium",
        dateUpdated: "",
        description: "Add a feature\nqoder-model: claude-opus-4-1\n",
        comments: [],
        attachments: [],
      },
      path.join(os.tmpdir(), "qoder-spec", "task-1-Agent.md"),
    );

    expect(mockLogger.warn).not.toHaveBeenCalled();
  });

  it("should still run the task when the model list cannot be fetched", async () => {
    mockExecFile.mockImplementation(
      (
        _command: string,
        args: string[],
        _options: unknown,
        callback: (error: Error | null, stdout: string, stderr: string) => void,
      ) => {
        if (args.includes("--list-models")) {
          callback(
            Object.assign(new Error("Command failed"), {
              code: 1,
              killed: false,
              stderr: "boom",
              stdout: "",
            }),
            "",
            "",
          );
          return;
        }
        callback(null, JSON.stringify({ result: "Done" }), "");
      },
    );

    const client = new QoderClient(config);
    const summary = await client.performTask(
      {
        id: "task-1",
        projectId: "project-1",
        title: "Implement feature",
        status: "To Do",
        priority: "medium",
        dateUpdated: "",
        description: "Add a feature\nqoder-model: claude-opus-4-1\n",
        comments: [],
        attachments: [],
      },
      path.join(os.tmpdir(), "qoder-spec", "task-1-Agent.md"),
    );

    expect(summary).toBe(
      "Done\n\n---\nModel: claude-opus-4-1 · Duration: 0s",
    );
    // The failure is logged once and the validation is skipped: the task
    // still runs with the model the CLI resolves on its own.
    expect(mockLogger.warn).toHaveBeenCalledTimes(1);
    expect(mockLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        "model listing failed (Command failed): the model check is skipped for 5 minutes",
      ),
    );
  });

  it("should list the models only once across tasks", async () => {
    respondToCli(JSON.stringify({ result: "Done" }), "MODEL\nAuto\n");

    const client = new QoderClient(config);
    const notesFile = path.join(os.tmpdir(), "qoder-spec", "task-1-Agent.md");
    const task = {
      id: "task-1",
      projectId: "project-1",
      title: "Implement feature",
      status: "To Do",
      priority: "medium",
      dateUpdated: "",
      description: "Add a feature\nqoder-model: claude-opus-4-1\n",
      comments: [],
      attachments: [],
    };
    await client.performTask(task, notesFile);
    await client.performTask(task, notesFile);

    expect(
      mockExecFile.mock.calls.filter((call) =>
        (call[1] as string[]).includes("--list-models"),
      ),
    ).toHaveLength(1);
  });

  it("should not retry a failed model listing within the TTL", async () => {
    mockExecFile.mockImplementation(
      (
        _command: string,
        args: string[],
        _options: unknown,
        callback: (error: Error | null, stdout: string, stderr: string) => void,
      ) => {
        if (args.includes("--list-models")) {
          callback(
            Object.assign(new Error("Command failed"), {
              code: 1,
              killed: false,
              stderr: "boom",
              stdout: "",
            }),
            "",
            "",
          );
          return;
        }
        callback(null, JSON.stringify({ result: "Done" }), "");
      },
    );

    const client = new QoderClient(config);
    const task = {
      id: "task-1",
      projectId: "project-1",
      title: "Implement feature",
      status: "To Do",
      priority: "medium",
      dateUpdated: "",
      description: "Add a feature\nagent-model: claude-opus-4-1\n",
      comments: [],
      attachments: [],
    };
    await client.performTask(
      task,
      path.join(os.tmpdir(), "qoder-spec", "task-1-Agent.md"),
    );
    await client.performTask(
      task,
      path.join(os.tmpdir(), "qoder-spec", "task-2-Agent.md"),
    );

    expect(
      mockExecFile.mock.calls.filter((call) =>
        (call[1] as string[]).includes("--list-models"),
      ),
    ).toHaveLength(1);
  });

  it("should retry a failed model listing after the TTL", async () => {
    let now = 1000000;
    const nowSpy = jest.spyOn(Date, "now").mockImplementation(() => now);
    try {
      mockExecFile.mockImplementation(
        (
          _command: string,
          args: string[],
          _options: unknown,
          callback: (error: Error | null, stdout: string, stderr: string) => void,
        ) => {
          if (args.includes("--list-models")) {
            callback(
              Object.assign(new Error("Command failed"), {
                code: 1,
                killed: false,
                stderr: "boom",
                stdout: "",
              }),
              "",
              "",
            );
            return;
          }
          callback(null, JSON.stringify({ result: "Done" }), "");
        },
      );

      const client = new QoderClient(config);
      const task = {
        id: "task-1",
        projectId: "project-1",
        title: "Implement feature",
        status: "To Do",
        priority: "medium",
        dateUpdated: "",
        description: "Add a feature\nagent-model: claude-opus-4-1\n",
        comments: [],
        attachments: [],
      };
      await client.performTask(
        task,
        path.join(os.tmpdir(), "qoder-spec", "task-1-Agent.md"),
      );
      await client.performTask(
        task,
        path.join(os.tmpdir(), "qoder-spec", "task-2-Agent.md"),
      );
      expect(
        mockExecFile.mock.calls.filter((call) =>
          (call[1] as string[]).includes("--list-models"),
        ),
      ).toHaveLength(1);

      now += MODEL_LIST_FAILURE_TTL_MS + 1;
      await client.performTask(
        task,
        path.join(os.tmpdir(), "qoder-spec", "task-3-Agent.md"),
      );
      expect(
        mockExecFile.mock.calls.filter((call) =>
          (call[1] as string[]).includes("--list-models"),
        ),
      ).toHaveLength(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("should keep the credits file valid under concurrent writes and reads", async () => {
    let credits = 0;
    mockExecFile.mockImplementation(
      (
        _command: string,
        args: string[],
        _options: unknown,
        callback: (error: Error | null, stdout: string, stderr: string) => void,
      ) => {
        if (args.includes("--list-models")) {
          callback(null, "MODEL\nAuto\n", "");
          return;
        }
        credits += 1;
        callback(
          null,
          JSON.stringify({ result: "Done", total_credits: credits }),
          "",
        );
      },
    );

    const client = new QoderClient(config);
    const creditsFile = path.join(
      os.tmpdir(),
      "qoder-spec",
      "data",
      "qoder-credits.json",
    );
    const task = {
      id: "task-1",
      projectId: "project-1",
      title: "Implement feature",
      status: "To Do",
      priority: "medium",
      dateUpdated: "",
      description: "Add a feature\nagent-model: Auto\n",
      comments: [],
      attachments: [],
    };
    const reads = Array.from({ length: 20 }, async () => {
      for (let attempt = 0; attempt < 10; attempt += 1) {
        await new Promise((resolve) => setImmediate(resolve));
        if (await fse.pathExists(creditsFile)) {
          const content = await fse.readJson(creditsFile);
          expect(typeof content.credits).toBe("number");
        }
      }
    });
    await Promise.all([
      ...Array.from({ length: 20 }, (_, index) =>
        client.performTask(
          task,
          path.join(
            os.tmpdir(),
            "qoder-spec",
            `concurrent-${index}-Agent.md`,
          ),
        ),
      ),
      ...reads,
    ]);

    const content = await fse.readJson(creditsFile);
    expect(typeof content.credits).toBe("number");
    await expect(client.readUsage()).resolves.toEqual(expect.any(Number));
  });

  it("should not check the models when the task runs with the CLI default", async () => {
    mockExecFile.mockImplementation(
      (
        _command: string,
        _args: string[],
        _options: unknown,
        callback: (error: Error | null, stdout: string, stderr: string) => void,
      ) => callback(null, JSON.stringify({ result: "Done" }), ""),
    );

    const client = new QoderClient(config);
    await client.performTask(
      {
        id: "task-1",
        projectId: "project-1",
        title: "Implement feature",
        status: "To Do",
        priority: "medium",
        dateUpdated: "",
        description: "Add a feature",
        comments: [],
        attachments: [],
      },
      path.join(os.tmpdir(), "qoder-spec", "task-1-Agent.md"),
    );

    expect(mockExecFile).toHaveBeenCalledTimes(1);
    expect(mockExecFile.mock.calls[0][1]).not.toContain("--list-models");
  });

  it("should append the model and credits footer to the task summary", async () => {
    const dataDir = path.join(os.tmpdir(), "qoder-spec", "data");
    await fse.outputJson(path.join(dataDir, "qoder-credits.json"), {
      credits: 16.41,
    });
    mockExecFile.mockImplementation(
      (
        _command: string,
        _args: string[],
        _options: unknown,
        callback: (error: Error | null, stdout: string, stderr: string) => void,
      ) =>
        callback(
          null,
          JSON.stringify({ result: "Done", total_credits: 16.35 }),
          "",
        ),
    );

    const client = new QoderClient(config);
    const summary = await client.performTask(
      {
        id: "task-1",
        projectId: "project-1",
        title: "Implement feature",
        status: "To Do",
        priority: "medium",
        dateUpdated: "",
        description: "Add a feature\nqoder-model: claude-opus-4-1",
        comments: [],
        attachments: [],
      },
      path.join(os.tmpdir(), "qoder-spec", "task-1-Agent.md"),
    );

    expect(summary).toBe(
      "Done\n\n---\nModel: claude-opus-4-1 · Qoder credits used: 16.35 · Duration: 0s",
    );
    expect(
      await fse.readJson(path.join(dataDir, "qoder-credits.json")),
    ).toEqual({ credits: 16.35 });
  });

  it("should display the auto model and a single credits value on the first task", async () => {
    mockExecFile.mockImplementation(
      (
        _command: string,
        _args: string[],
        _options: unknown,
        callback: (error: Error | null, stdout: string, stderr: string) => void,
      ) =>
        callback(
          null,
          JSON.stringify({ result: "Done", total_credits: 16.35 }),
          "",
        ),
    );

    const client = new QoderClient(config);
    const summary = await client.performTask(
      {
        id: "task-1",
        projectId: "project-1",
        title: "Implement feature",
        status: "To Do",
        priority: "medium",
        dateUpdated: "",
        description: "Add a feature",
        comments: [],
        attachments: [],
      },
      path.join(os.tmpdir(), "qoder-spec", "task-1-Agent.md"),
    );

    expect(summary).toBe(
      "Done\n\n---\nModel: auto · Qoder credits used: 16.35 · Duration: 0s",
    );
    // Without any configured model the CLI runs with its own default,
    // so no --model argument is passed at all.
    const [, args] = mockExecFile.mock.calls.find((call) =>
      (call[1] as string[]).includes("-p"),
    );
    expect(args).not.toContain("--model");
  });

  it("should accept the probe reply from the json result field", async () => {
    mockExecFile.mockImplementation(
      (
        _command: string,
        _args: string[],
        _options: unknown,
        callback: (error: Error | null, stdout: string, stderr: string) => void,
      ) =>
        callback(
          null,
          JSON.stringify({
            type: "result",
            subtype: "success",
            is_error: false,
            result: "OK",
          }),
          "",
        ),
    );

    const client = new QoderClient(config);
    await expect(client.checkAuthentication()).resolves.toBeUndefined();
  });

  it("should fall back to the json result field when qoder does not write a summary file", async () => {
    mockExecFile.mockImplementation(
      (
        _command: string,
        _args: string[],
        _options: unknown,
        callback: (error: Error | null, stdout: string, stderr: string) => void,
      ) =>
        callback(
          null,
          JSON.stringify({
            type: "result",
            subtype: "success",
            duration_ms: 118561,
            is_error: false,
            num_turns: 21,
            result:
              "Documented eight prioritized skill recommendations in the task's Agent Notes.",
            stop_reason: "end_turn",
            session_id: "2e853ece-ff3b-42b4-8e2d-61a9fee59f3e",
          }),
          "",
        ),
    );

    const client = new QoderClient(config);
    const summary = await client.performTask(
      {
        id: "task-1",
        projectId: "project-1",
        title: "Suggest skills",
        status: "To Do",
        priority: "medium",
        dateUpdated: "",
        description: "",
        comments: [],
        attachments: [],
      },
      path.join(os.tmpdir(), "qoder-spec", "task-1-Agent.md"),
    );

    expect(summary).toBe(
      "Documented eight prioritized skill recommendations in the task's Agent Notes.\n\n---\nModel: auto · Duration: 0s",
    );
  });

  it("should extract the reply when the json envelope is surrounded by other output", async () => {
    mockExecFile.mockImplementation(
      (
        _command: string,
        _args: string[],
        _options: unknown,
        callback: (error: Error | null, stdout: string, stderr: string) => void,
      ) =>
        callback(
          null,
          `Warning: deprecated flag\n${JSON.stringify({ result: "Implemented the feature" })}\n`,
          "",
        ),
    );

    const client = new QoderClient(config);
    const summary = await client.performTask(
      {
        id: "task-1",
        projectId: "project-1",
        title: "Implement feature",
        status: "To Do",
        priority: "medium",
        dateUpdated: "",
        description: "",
        comments: [],
        attachments: [],
      },
      path.join(os.tmpdir(), "qoder-spec", "task-1-Agent.md"),
    );

    expect(summary).toBe(
      "Implemented the feature\n\n---\nModel: auto · Duration: 0s",
    );
  });

  it("should fall back to plain stdout when the output is not json", async () => {
    mockExecFile.mockImplementation(
      (
        _command: string,
        _args: string[],
        _options: unknown,
        callback: (error: Error | null, stdout: string, stderr: string) => void,
      ) => callback(null, "  Implemented the feature  \n", ""),
    );

    const client = new QoderClient(config);
    const summary = await client.performTask(
      {
        id: "task-1",
        projectId: "project-1",
        title: "Implement feature",
        status: "To Do",
        priority: "medium",
        dateUpdated: "",
        description: "Add a feature",
        comments: [],
        attachments: [],
      },
      path.join(os.tmpdir(), "qoder-spec", "task-1-Agent.md"),
    );

    expect(summary).toBe(
      "Implemented the feature\n\n---\nModel: auto · Duration: 0s",
    );
  });

  it("should return a fallback summary when qoder returns no output", async () => {
    mockExecFile.mockImplementation(
      (
        _command: string,
        _args: string[],
        _options: unknown,
        callback: (error: Error | null, stdout: string, stderr: string) => void,
      ) => callback(null, "", ""),
    );

    const client = new QoderClient(config);
    const summary = await client.performTask(
      {
        id: "task-1",
        projectId: "project-1",
        title: "Implement feature",
        status: "To Do",
        priority: "medium",
        dateUpdated: "",
        description: "",
        comments: [],
        attachments: [],
      },
      "/tmp/qoder-spec/task-1-Agent.md",
    );

    expect(summary).toBe(
      "Task executed (no output returned by Qoder)\n\n---\nModel: auto · Duration: 0s",
    );
  });

  it("should include the CLI output when task execution fails", async () => {
    mockExecFile.mockImplementation(
      (
        _command: string,
        _args: string[],
        _options: unknown,
        callback: (error: Error | null, stdout: string, stderr: string) => void,
      ) =>
        callback(
          Object.assign(new Error("Command failed"), {
            code: 1,
            killed: false,
            stderr: "boom",
            stdout: "",
          }),
          "",
          "",
        ),
    );

    const client = new QoderClient(config);
    await expect(
      client.performTask(
        {
          id: "task-1",
          projectId: "project-1",
          title: "Implement feature",
          status: "To Do",
          priority: "medium",
          dateUpdated: "",
          description: "",
          comments: [],
          attachments: [],
        },
        "/tmp/qoder-spec/task-1-Agent.md",
      ),
    ).rejects.toThrow("Qoder task execution failed:\nboom");
  });

  it("should run a standalone prompt and return the reply", async () => {
    mockExecFile.mockImplementation(
      (
        _command: string,
        _args: string[],
        _options: unknown,
        callback: (error: Error | null, stdout: string, stderr: string) => void,
      ) =>
        callback(
          null,
          JSON.stringify({ result: "Generated note", total_credits: 15.5 }),
          "",
        ),
    );

    const client = new QoderClient(config);
    const reply = await client.runPrompt("Write a note about the agent");

    expect(reply).toBe("Generated note");
    expect(mockExecFile).toHaveBeenCalledTimes(1);
    const [command, args, options] = mockExecFile.mock.calls[0];
    expect(command).toBe("qoder");
    expect(args).toEqual([
      "-p",
      "Write a note about the agent",
      "--output-format",
      "json",
      "--tools",
      "",
      "--strict-mcp-config",
      "--no-session-persistence",
      "--system-prompt",
      "You are a concise assistant. Answer the user's request directly without using tools.",
    ]);
    expect(options).toMatchObject({ detached: true });
  });

  it("should kill the prompt process group at the timeout", async () => {
    const client = new QoderClient(config);
    await expectGroupKillAtTimeout(
      () => client.runPrompt("Write a note about the agent"),
      600000,
      "Qoder prompt timed out after 600 seconds",
    );
  });

  it("should apply the default model to standalone prompts", async () => {
    mockExecFile.mockImplementation(
      (
        _command: string,
        _args: string[],
        _options: unknown,
        callback: (error: Error | null, stdout: string, stderr: string) => void,
      ) => callback(null, JSON.stringify({ result: "reply" }), ""),
    );

    const client = new QoderClient(config, {
      defaultModel: "claude-sonnet-4-5",
      defaultTimeout: null,
      actions: [],
    });
    await expect(client.runPrompt("hello")).resolves.toBe("reply");

    const [, args] = mockExecFile.mock.calls[0];
    expect(args).toEqual([
      "-p",
      "hello",
      "--model",
      "claude-sonnet-4-5",
      "--output-format",
      "json",
      "--tools",
      "",
      "--strict-mcp-config",
      "--no-session-persistence",
      "--system-prompt",
      "You are a concise assistant. Answer the user's request directly without using tools.",
    ]);
  });

  it("should persist the credits reported by standalone prompts", async () => {
    mockExecFile.mockImplementation(
      (
        _command: string,
        _args: string[],
        _options: unknown,
        callback: (error: Error | null, stdout: string, stderr: string) => void,
      ) =>
        callback(
          null,
          JSON.stringify({ result: "reply", total_credits: 14.25 }),
          "",
        ),
    );

    const client = new QoderClient(config);
    await client.runPrompt("hello");

    const creditsFile = path.join(
      os.tmpdir(),
      "qoder-spec",
      "data",
      "qoder-credits.json",
    );
    expect(await fse.readJson(creditsFile)).toEqual({ credits: 14.25 });
  });

  it("should report the credits used by the last run in the usage summary", async () => {
    await fse.outputJson(path.join(os.tmpdir(), "qoder-spec", "data", "qoder-credits.json"), {
      credits: 16.41,
    });

    const client = new QoderClient(config);
    await expect(client.usageSummary()).resolves.toBe(
      "Qoder credits used by the last run: 16.41",
    );
  });

  it("should report unknown credits in the usage summary when nothing was persisted", async () => {
    const client = new QoderClient(config);
    await expect(client.usageSummary()).resolves.toBe(
      "Qoder credits not reported by the CLI",
    );
  });

  it("should fall back to the raw stdout for standalone prompts without a JSON envelope", async () => {
    mockExecFile.mockImplementation(
      (
        _command: string,
        _args: string[],
        _options: unknown,
        callback: (error: Error | null, stdout: string, stderr: string) => void,
      ) => callback(null, "plain text reply", ""),
    );

    const client = new QoderClient(config);
    await expect(client.runPrompt("hello")).resolves.toBe("plain text reply");
  });

  it("should report a missing CLI for standalone prompts", async () => {
    mockExecFile.mockImplementation(
      (
        _command: string,
        _args: string[],
        _options: unknown,
        callback: (error: Error | null, stdout: string, stderr: string) => void,
      ) =>
        callback(
          Object.assign(new Error("spawn qoder ENOENT"), {
            code: "ENOENT",
          }),
          "",
          "",
        ),
    );

    const client = new QoderClient(config);
    await expect(client.runPrompt("hello")).rejects.toThrow(
      "Qoder CLI 'qoder' not found in PATH",
    );
  });
  it("should start a new session with an explicit id and persist the reported session id", async () => {
    const client = new QoderClient(config);
    const stateFile = path.join(config.DATA_DIR, "sessions", "task-1.json");
    const sessionTask = () => ({
      id: "task-1",
      projectId: "project-1",
      title: "Implement feature",
      status: "To Do",
      priority: "medium",
      description: "Add a feature",
      dateUpdated: "",
      comments: [],
      attachments: [],
    });

    mockExecFile.mockImplementation(
      (
        _command: string,
        _args: string[],
        _options: unknown,
        callback: (error: Error | null, stdout: string, stderr: string) => void,
      ) =>
        callback(
          null,
          JSON.stringify({
            result: "Done",
            session_id: "reported-session",
            total_credits: 3,
            num_turns: 2,
            usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 5 },
          }),
          "",
        ),
    );

    await client.performTask(
      sessionTask(),
      path.join(config.DATA_DIR, "tasks", "task-1-Agent.md"),
      { sessionContinuity: true, sessionStateFile: stateFile },
    );

    const args = promptArgs();
    const idIndex = args.indexOf("--session-id");
    expect(idIndex).toBeGreaterThan(0);
    expect(args[idIndex + 1]).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(args).not.toContain("--resume");
    expect(args).not.toContain("--fork-session");
    expect(await fse.readJson(stateFile)).toEqual({ qoder: "reported-session" });
    expect(
      mockLogger.info.mock.calls.some(
        (call) =>
          String(call[0]).includes("Qoder session metrics (task)") &&
          String(call[0]).includes("credits=3.00") &&
          String(call[0]).includes("context_tokens=15") &&
          String(call[0]).includes("turns=2") &&
          String(call[0]).includes("session_id=reported-session"),
      ),
    ).toBe(true);
  });

  it("should resume and fork the persisted session id", async () => {
    const client = new QoderClient(config);
    const stateFile = path.join(config.DATA_DIR, "sessions", "task-1.json");
    const sessionTask = () => ({
      id: "task-1",
      projectId: "project-1",
      title: "Implement feature",
      status: "To Do",
      priority: "medium",
      description: "Add a feature",
      dateUpdated: "",
      comments: [],
      attachments: [],
    });

    await fse.outputJson(stateFile, { qoder: "persisted-id" });
    mockExecFile.mockImplementation(
      (
        _command: string,
        _args: string[],
        _options: unknown,
        callback: (error: Error | null, stdout: string, stderr: string) => void,
      ) =>
        callback(
          null,
          JSON.stringify({ result: "Done", session_id: "persisted-id" }),
          "",
        ),
    );

    await client.performTask(
      sessionTask(),
      path.join(config.DATA_DIR, "tasks", "task-1-Agent.md"),
      {
        sessionContinuity: true,
        sessionStateFile: stateFile,
        resumeSession: true,
      },
    );
    let args = promptArgs();
    expect(args).toContain("--resume");
    expect(args[args.indexOf("--resume") + 1]).toBe("persisted-id");
    expect(args).not.toContain("--session-id");
    expect(args).not.toContain("--fork-session");

    mockExecFile.mockClear();
    mockExecFile.mockImplementation(
      (
        _command: string,
        _args: string[],
        _options: unknown,
        callback: (error: Error | null, stdout: string, stderr: string) => void,
      ) =>
        callback(
          null,
          JSON.stringify({ result: "Done", session_id: "forked-id" }),
          "",
        ),
    );
    await client.performTask(
      sessionTask(),
      path.join(config.DATA_DIR, "tasks", "task-1-Agent.md"),
      {
        sessionContinuity: true,
        sessionStateFile: stateFile,
        resumeSession: true,
        forkSession: true,
      },
    );
    args = promptArgs();
    expect(args).toContain("--resume");
    expect(args[args.indexOf("--resume") + 1]).toBe("persisted-id");
    expect(args).toContain("--fork-session");
    expect(await fse.readJson(stateFile)).toEqual({ qoder: "forked-id" });
  });

});
