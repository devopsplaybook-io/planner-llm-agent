import { execFile } from "child_process";
import {
  buildChildEnv,
  CHILD_ENV_STRIPPED_PREFIXES,
  CliAbortedError,
  ExecFileError,
  extractErrorDetail,
  extractErrorOutputTail,
  PROCESS_GROUP_KILL_GRACE_MS,
  runCli,
  terminateLiveProcessGroups,
} from "./CliUtils";

jest.mock("child_process", () => ({
  execFile: jest.fn(),
}));

const mockExecFile = execFile as unknown as jest.Mock;

// The spawned pid reported by the fake child process.
const FAKE_PID = 4242;

type ExecCallback = (
  error: Error | null,
  stdout: string,
  stderr: string,
) => void;

type SignalRecord = { pid: number; signal: string | number | undefined };

describe("CliUtils", () => {
  let killSpy: jest.SpyInstance;
  // Process groups considered still alive by the process.kill mock: the
  // liveness probe (signal 0) succeeds for them and fails with ESRCH for the
  // others, like a real process-group probe.
  let liveGroups: Set<number>;
  // Process groups whose members ignore SIGTERM.
  let sigtermIgnoringGroups: Set<number>;
  let signalCalls: SignalRecord[];
  // The execFile completion callback captured from the fake spawn, invoked
  // by the tests to simulate the end of the CLI process.
  let execCallback: ExecCallback = () => undefined;

  const signalsSent = (): SignalRecord[] =>
    signalCalls.filter((call) => call.signal !== 0);

  beforeEach(() => {
    jest.useFakeTimers();
    mockExecFile.mockReset();
    mockExecFile.mockImplementation(
      (
        _command: string,
        _args: string[],
        _options: unknown,
        callback: ExecCallback,
      ) => {
        execCallback = callback;
        return { pid: FAKE_PID };
      },
    );
    liveGroups = new Set();
    sigtermIgnoringGroups = new Set();
    signalCalls = [];
    killSpy = jest.spyOn(process, "kill").mockImplementation(
      ((pid: number, signal?: string | number) => {
        signalCalls.push({ pid, signal });
        const pgid = -pid;
        if (signal === 0) {
          if (liveGroups.has(pgid)) {
            return true;
          }
          const error = new Error("kill ESRCH") as NodeJS.ErrnoException;
          error.code = "ESRCH";
          throw error;
        }
        if (signal === "SIGTERM") {
          if (!sigtermIgnoringGroups.has(pgid)) {
            liveGroups.delete(pgid);
          }
          return true;
        }
        if (signal === "SIGKILL") {
          liveGroups.delete(pgid);
          return true;
        }
        return true;
      }) as unknown as typeof process.kill,
    );
  });

  afterEach(() => {
    jest.useRealTimers();
    killSpy.mockRestore();
  });

  it("should strip the agent-only prefixes from a copy of the base environment", () => {
    const base: NodeJS.ProcessEnv = {
      OPENTELEMETRY_COLLECTOR_HTTP_TRACES: "http://otel/traces",
      opentelemetry_collect_authorization_header: "Bearer secret",
      OPENTELEMETRY_OTHER: "x",
      NOTIFICATIONS_API: "http://notifications",
      notifications_token: "token",
      PLANNER_URL: "http://planner",
      OTEL_LIGHT_API_TOKEN: "otel-token",
      UNDEFINED_VALUE: undefined,
    };
    const env = buildChildEnv(base);
    expect(env).toEqual({
      PLANNER_URL: "http://planner",
      OTEL_LIGHT_API_TOKEN: "otel-token",
    });
    expect(CHILD_ENV_STRIPPED_PREFIXES).toEqual([
      "OPENTELEMETRY_",
      "NOTIFICATIONS_",
    ]);
  });

  it("should pass the options through without the process-group kill", async () => {
    const options = {
      timeout: 1000,
      windowsHide: true,
      encoding: "utf8" as const,
    };
    const promise = runCli("cli", ["arg"], options);

    const [, , spawnOptions] = mockExecFile.mock.calls[0];
    expect(spawnOptions).toMatchObject(options);
    expect(spawnOptions.env).toEqual(expect.any(Object));
    expect(spawnOptions).not.toHaveProperty("killProcessGroup");
    execCallback(null, "out", "");
    await expect(promise).resolves.toEqual({ stdout: "out", stderr: "" });
    expect(killSpy).not.toHaveBeenCalled();
  });

  it("should strip the kill option and reject on failure without the process-group kill", async () => {
    const promise = runCli("cli", ["arg"], {
      encoding: "utf8",
      killProcessGroup: true,
      // Without a positive timeout the kill behavior stays opt-out.
    });

    const [, , spawnOptions] = mockExecFile.mock.calls[0];
    expect(spawnOptions).toMatchObject({
      encoding: "utf8",
      env: expect.any(Object),
    });
    expect(spawnOptions).not.toHaveProperty("killProcessGroup");

    const failure = Object.assign(new Error("Command failed"), {
      code: 1,
      killed: false,
    });
    execCallback(failure, "", "");
    await expect(promise).rejects.toBe(failure);
  });

  it("should spawn the CLI detached and manage the timeout itself with the process-group kill", async () => {
    const promise = runCli("cli", ["arg"], {
      timeout: 5000,
      windowsHide: true,
      encoding: "utf8",
      killProcessGroup: true,
    });

    const [, , spawnOptions] = mockExecFile.mock.calls[0];
    expect(spawnOptions).toMatchObject({
      detached: true,
      windowsHide: true,
      encoding: "utf8",
    });
    expect(spawnOptions).not.toHaveProperty("timeout");
    expect(spawnOptions).not.toHaveProperty("killProcessGroup");

    // At the timeout the whole process group receives SIGTERM and the run
    // is reported as killed even when the CLI exits successfully.
    jest.advanceTimersByTime(5000);
    expect(killSpy).toHaveBeenCalledWith(-FAKE_PID, "SIGTERM");
    execCallback(null, "out", "");
    await expect(promise).rejects.toMatchObject({ killed: true });
  });

  it("should escalate to SIGKILL after the grace period", async () => {
    const promise = runCli("cli", ["arg"], {
      timeout: 5000,
      encoding: "utf8",
      killProcessGroup: true,
    });

    jest.advanceTimersByTime(5000);
    expect(killSpy).toHaveBeenCalledTimes(1);
    expect(killSpy).toHaveBeenLastCalledWith(-FAKE_PID, "SIGTERM");

    jest.advanceTimersByTime(PROCESS_GROUP_KILL_GRACE_MS);
    expect(killSpy).toHaveBeenCalledTimes(2);
    expect(killSpy).toHaveBeenLastCalledWith(-FAKE_PID, "SIGKILL");

    execCallback(Object.assign(new Error("Command failed"), { code: null }), "", "");
    await expect(promise).rejects.toMatchObject({ killed: true });
  });

  it("should not signal the process group when the command completes before the timeout", async () => {
    const promise = runCli("cli", ["arg"], {
      timeout: 5000,
      encoding: "utf8",
      killProcessGroup: true,
    });

    execCallback(null, "out", "");
    await expect(promise).resolves.toEqual({ stdout: "out", stderr: "" });

    jest.advanceTimersByTime(60000 + PROCESS_GROUP_KILL_GRACE_MS);
    expect(signalsSent()).toEqual([]);
  });

  it("should terminate leftover members of the process group on normal exit", async () => {
    liveGroups.add(FAKE_PID);
    const promise = runCli("cli", ["arg"], {
      timeout: 5000,
      encoding: "utf8",
      killProcessGroup: true,
    });

    execCallback(null, "out", "");
    expect(signalCalls).toContainEqual({ pid: -FAKE_PID, signal: "SIGTERM" });

    // The group disappears on SIGTERM: the poll notices it on the next tick
    // and the run settles without escalating to SIGKILL.
    jest.advanceTimersByTime(50);
    await expect(promise).resolves.toEqual({ stdout: "out", stderr: "" });
    expect(signalsSent().filter((call) => call.signal === "SIGKILL")).toEqual([]);
  });

  it("should escalate to SIGKILL when the leftover group ignores SIGTERM on normal exit", async () => {
    liveGroups.add(FAKE_PID);
    sigtermIgnoringGroups.add(FAKE_PID);
    const promise = runCli("cli", ["arg"], {
      timeout: 5000,
      encoding: "utf8",
      killProcessGroup: true,
    });

    execCallback(null, "out", "");
    expect(signalCalls).toContainEqual({ pid: -FAKE_PID, signal: "SIGTERM" });

    jest.advanceTimersByTime(PROCESS_GROUP_KILL_GRACE_MS);
    await expect(promise).resolves.toEqual({ stdout: "out", stderr: "" });
    expect(signalsSent().filter((call) => call.signal === "SIGKILL")).toEqual([
      { pid: -FAKE_PID, signal: "SIGKILL" },
    ]);
  });

  it("should clean up the leftover process group on normal exit even when the CLI fails", async () => {
    liveGroups.add(FAKE_PID);
    const promise = runCli("cli", ["arg"], {
      timeout: 5000,
      encoding: "utf8",
      killProcessGroup: true,
    });

    const failure = Object.assign(new Error("Command failed"), { code: 1 });
    execCallback(failure, "out", "Error: boom\n");
    expect(signalCalls).toContainEqual({ pid: -FAKE_PID, signal: "SIGTERM" });

    jest.advanceTimersByTime(50);
    await expect(promise).rejects.toMatchObject({
      code: 1,
      stdout: "out",
      stderr: "Error: boom\n",
    });
    expect(signalsSent().filter((call) => call.signal === "SIGKILL")).toEqual([]);
  });

  it("should only probe the process group on normal exit when nothing is left behind", async () => {
    const promise = runCli("cli", ["arg"], {
      timeout: 5000,
      encoding: "utf8",
      killProcessGroup: true,
    });

    execCallback(null, "out", "");
    await expect(promise).resolves.toEqual({ stdout: "out", stderr: "" });
    expect(signalCalls).toContainEqual({ pid: -FAKE_PID, signal: 0 });
    expect(signalsSent()).toEqual([]);
  });

  it("should not arm the timeout when the process group cannot be signaled", async () => {
    killSpy.mockImplementation(() => {
      throw new Error("kill ESRCH");
    });

    const promise = runCli("cli", ["arg"], {
      timeout: 5000,
      encoding: "utf8",
      killProcessGroup: true,
    });

    jest.advanceTimersByTime(5000);
    execCallback(null, "out", "");
    await expect(promise).rejects.toMatchObject({ killed: true });
  });

  it("should attach the captured output to the rejected error without the process-group kill", async () => {
    const promise = runCli("cli", ["arg"], { encoding: "utf8" });

    const failure = Object.assign(new Error("Command failed"), { code: 1 });
    execCallback(failure, "partial output", "Error: boom\n");

    await expect(promise).rejects.toMatchObject({
      stdout: "partial output",
      stderr: "Error: boom\n",
    });
  });

  it("should keep the output already carried by the error", async () => {
    const promise = runCli("cli", ["arg"], { encoding: "utf8" });

    const failure = Object.assign(new Error("Command failed"), {
      code: 1,
      stderr: "original stderr",
    });
    execCallback(failure, "callback stdout", "callback stderr");

    await expect(promise).rejects.toMatchObject({
      stdout: "callback stdout",
      stderr: "original stderr",
    });
  });

  it("should attach the captured output to the rejected error with the process-group kill", async () => {
    const promise = runCli("cli", ["arg"], {
      timeout: 5000,
      encoding: "utf8",
      killProcessGroup: true,
    });

    const failure = Object.assign(new Error("Command failed"), { code: 1 });
    execCallback(failure, "out", "Error: boom\n");

    await expect(promise).rejects.toMatchObject({
      stdout: "out",
      stderr: "Error: boom\n",
    });
  });

  describe("abort signal", () => {
    it("should reject without spawning when the signal is already aborted", async () => {
      const controller = new AbortController();
      controller.abort();

      await expect(
        runCli("cli", ["arg"], {
          encoding: "utf8",
          abortSignal: controller.signal,
        }),
      ).rejects.toBeInstanceOf(CliAbortedError);
      expect(mockExecFile).not.toHaveBeenCalled();
    });

    it("should kill the process group and reject with CliAbortedError when aborted mid-run", async () => {
      const controller = new AbortController();
      const promise = runCli("cli", ["arg"], {
        timeout: 60000,
        encoding: "utf8",
        killProcessGroup: true,
        abortSignal: controller.signal,
      });

      controller.abort();
      expect(killSpy).toHaveBeenCalledWith(-FAKE_PID, "SIGTERM");

      jest.advanceTimersByTime(PROCESS_GROUP_KILL_GRACE_MS);
      expect(killSpy).toHaveBeenLastCalledWith(-FAKE_PID, "SIGKILL");

      execCallback(null, "out", "");
      await expect(promise).rejects.toBeInstanceOf(CliAbortedError);
    });

    it("should kill the child and reject with CliAbortedError without the process-group kill", async () => {
      const childKill = jest.fn();
      mockExecFile.mockImplementationOnce(
        (
          _command: string,
          _args: string[],
          _options: unknown,
          callback: ExecCallback,
        ) => {
          execCallback = callback;
          return { pid: FAKE_PID, kill: childKill };
        },
      );

      const controller = new AbortController();
      const promise = runCli("cli", ["arg"], {
        encoding: "utf8",
        abortSignal: controller.signal,
      });

      controller.abort();
      expect(childKill).toHaveBeenCalledWith("SIGTERM");

      execCallback(null, "out", "");
      await expect(promise).rejects.toBeInstanceOf(CliAbortedError);
    });

    it("should still resolve when the command settles before the abort fires", async () => {
      const controller = new AbortController();
      const promise = runCli("cli", ["arg"], {
        timeout: 60000,
        encoding: "utf8",
        killProcessGroup: true,
        abortSignal: controller.signal,
      });

      execCallback(null, "out", "");
      controller.abort();

      await expect(promise).resolves.toEqual({ stdout: "out", stderr: "" });
      jest.advanceTimersByTime(PROCESS_GROUP_KILL_GRACE_MS);
      expect(signalsSent()).toEqual([]);
    });
  });

  describe("sanitized child environment", () => {
    const originalEnv = process.env;
    const strippedEnv: NodeJS.ProcessEnv = {
      OPENTELEMETRY_COLLECTOR_HTTP_TRACES: "http://otel/traces",
      OPENTELEMETRY_COLLECTOR_HTTP_METRICS: "http://otel/metrics",
      OPENTELEMETRY_COLLECTOR_HTTP_LOGS: "http://otel/logs",
      OPENTELEMETRY_COLLECT_AUTHORIZATION_HEADER: "Bearer secret",
      NOTIFICATIONS_API: "http://notifications",
      NOTIFICATIONS_TOKEN: "notifications-token",
    };
    const keptEnv: NodeJS.ProcessEnv = {
      PLANNER_URL: "http://planner",
      PLANNER_API_KEY: "planner-key",
      OTEL_LIGHT_API_TOKEN: "otel-token",
      KUBERNETES_WEB_TOKEN_HOMELAB: "kube-homelab-token",
      GITHUB_TOKEN: "github-token",
      GH_TOKEN: "gh-token",
      GH_TOKEN_ACME: "gh-acme-token",
      QODER_PERSONAL_ACCESS_TOKEN: "qoder-token",
      PATH: "/usr/bin:/bin",
      HOME: "/home/planner",
    };

    beforeEach(() => {
      process.env = { ...originalEnv, ...strippedEnv, ...keptEnv };
    });

    afterEach(() => {
      process.env = originalEnv;
    });

    const expectSanitizedEnv = (): void => {
      const [, , spawnOptions] = mockExecFile.mock.calls[0];
      const childEnv = spawnOptions.env as NodeJS.ProcessEnv;
      for (const [key, value] of Object.entries(keptEnv)) {
        expect(childEnv[key]).toBe(value);
      }
      for (const key of Object.keys(strippedEnv)) {
        expect(childEnv).not.toHaveProperty(key);
      }
      // The agent keeps its own live configuration untouched.
      for (const [key, value] of Object.entries(strippedEnv)) {
        expect(process.env[key]).toBe(value);
      }
    };

    it("should filter the child env without the process-group kill", async () => {
      const promise = runCli("cli", ["arg"], { encoding: "utf8" });
      expectSanitizedEnv();
      execCallback(null, "out", "");
      await expect(promise).resolves.toEqual({ stdout: "out", stderr: "" });
    });

    it("should filter the child env with the process-group kill", async () => {
      const promise = runCli("cli", ["arg"], {
        timeout: 5000,
        encoding: "utf8",
        killProcessGroup: true,
      });
      expectSanitizedEnv();
      execCallback(null, "out", "");
      await expect(promise).resolves.toEqual({ stdout: "out", stderr: "" });
    });

    it("should not let a provided env reintroduce the stripped variables", async () => {
      const promise = runCli("cli", ["arg"], {
        encoding: "utf8",
        env: {
          OPENTELEMETRY_COLLECTOR_HTTP_TRACES: "http://otel/traces",
          NOTIFICATIONS_TOKEN: "notifications-token",
          EXTRA_VARIABLE: "kept",
        },
      });
      const [, , spawnOptions] = mockExecFile.mock.calls[0];
      const childEnv = spawnOptions.env as NodeJS.ProcessEnv;
      expect(childEnv.EXTRA_VARIABLE).toBe("kept");
      expect(childEnv).not.toHaveProperty("OPENTELEMETRY_COLLECTOR_HTTP_TRACES");
      expect(childEnv).not.toHaveProperty("NOTIFICATIONS_TOKEN");
      execCallback(null, "out", "");
      await expect(promise).resolves.toEqual({ stdout: "out", stderr: "" });
    });
  });

  describe("terminateLiveProcessGroups", () => {
    it("should resolve immediately when no process group is live", async () => {
      await expect(terminateLiveProcessGroups(5000)).resolves.toBeUndefined();
      expect(killSpy).not.toHaveBeenCalled();
    });

    it("should SIGTERM the live groups and resolve when they settle", async () => {
      const cliPromise = runCli("cli", ["arg"], {
        timeout: 60000,
        encoding: "utf8",
        killProcessGroup: true,
      });
      const terminatePromise = terminateLiveProcessGroups(5000);

      expect(killSpy).toHaveBeenCalledWith(-FAKE_PID, "SIGTERM");

      // The CLI settles and deregisters: the termination resolves without
      // escalating to SIGKILL.
      execCallback(null, "out", "");
      await expect(cliPromise).resolves.toEqual({ stdout: "out", stderr: "" });
      jest.advanceTimersByTime(50);
      await expect(terminatePromise).resolves.toBeUndefined();
      expect(killSpy).not.toHaveBeenCalledWith(-FAKE_PID, "SIGKILL");
    });

    it("should escalate to SIGKILL for the groups still alive at the deadline", async () => {
      const cliPromise = runCli("cli", ["arg"], {
        timeout: 60000,
        encoding: "utf8",
        killProcessGroup: true,
      });
      const terminatePromise = terminateLiveProcessGroups(100);

      expect(killSpy).toHaveBeenCalledWith(-FAKE_PID, "SIGTERM");

      // The CLI never settles: the wait hits the deadline.
      jest.advanceTimersByTime(100);
      await expect(terminatePromise).resolves.toBeUndefined();
      expect(killSpy).toHaveBeenLastCalledWith(-FAKE_PID, "SIGKILL");

      execCallback(null, "out", "");
      await expect(cliPromise).resolves.toEqual({ stdout: "out", stderr: "" });
    });

    it("should not signal anything once the run deregistered its group", async () => {
      const cliPromise = runCli("cli", ["arg"], {
        timeout: 60000,
        encoding: "utf8",
        killProcessGroup: true,
      });
      execCallback(null, "out", "");
      await expect(cliPromise).resolves.toEqual({ stdout: "out", stderr: "" });

      await expect(terminateLiveProcessGroups(5000)).resolves.toBeUndefined();
      expect(signalsSent()).toEqual([]);
    });
  });

  describe("stdin input", () => {
    // Replace the default spawn with a child whose stdin records writes.
    const mockChildWithStdin = () => {
      const stdin = { on: jest.fn(), end: jest.fn() };
      mockExecFile.mockImplementation(
        (
          _command: string,
          _args: string[],
          _options: unknown,
          callback: ExecCallback,
        ) => {
          execCallback = callback;
          return { pid: FAKE_PID, stdin };
        },
      );
      return stdin;
    };

    it("should write the input option to the child's stdin without the process-group kill", async () => {
      const stdin = mockChildWithStdin();
      const promise = runCli("cli", ["arg"], {
        encoding: "utf8",
        input: "secret",
      });

      // The input never reaches execFile: it travels through stdin only.
      const [, , spawnOptions] = mockExecFile.mock.calls[0];
      expect(spawnOptions).not.toHaveProperty("input");
      expect(stdin.on).toHaveBeenCalledWith("error", expect.any(Function));
      expect(stdin.end).toHaveBeenCalledWith("secret");

      // A child that exits before consuming the input (EPIPE) is tolerated.
      const onError = stdin.on.mock.calls.find((call) => call[0] === "error")?.[1] as
        | ((error: Error) => void)
        | undefined;
      expect(() => onError?.(new Error("write EPIPE"))).not.toThrow();

      execCallback(null, "out", "");
      await expect(promise).resolves.toEqual({ stdout: "out", stderr: "" });
    });

    it("should write the input option to the child's stdin with the process-group kill", async () => {
      const stdin = mockChildWithStdin();
      const promise = runCli("cli", ["arg"], {
        timeout: 5000,
        encoding: "utf8",
        killProcessGroup: true,
        input: "secret",
      });

      const [, , spawnOptions] = mockExecFile.mock.calls[0];
      expect(spawnOptions).not.toHaveProperty("input");
      expect(spawnOptions).toMatchObject({ detached: true });
      expect(stdin.end).toHaveBeenCalledWith("secret");

      execCallback(null, "out", "");
      await expect(promise).resolves.toEqual({ stdout: "out", stderr: "" });
    });

    it("should not touch the child's stdin without the input option", async () => {
      const stdin = mockChildWithStdin();
      const promise = runCli("cli", ["arg"], { encoding: "utf8" });

      expect(stdin.on).not.toHaveBeenCalled();
      expect(stdin.end).not.toHaveBeenCalled();

      execCallback(null, "out", "");
      await expect(promise).resolves.toEqual({ stdout: "out", stderr: "" });
    });
  });

  describe("extractErrorDetail", () => {
    const failure = (
      message: string,
      fields: Partial<ExecFileError> = {},
    ): ExecFileError => Object.assign(new Error(message), fields);

    it("should report stderr before stdout", () => {
      expect(
        extractErrorDetail(
          failure("Command failed: cli", {
            stderr: "Error: boom",
            stdout: "out line",
          }),
        ),
      ).toBe("Error: boom\nout line");
    });

    it("should drop the Command failed header and keep the error lines", () => {
      expect(
        extractErrorDetail(
          failure(
            'Command failed: copilot -p Do the task --model "GPT-6 Luna"\nError: Model "GPT-6 Luna" from --model flag is not available.',
          ),
        ),
      ).toBe('Error: Model "GPT-6 Luna" from --model flag is not available.');
    });

    it("should keep a message without the Command failed header", () => {
      expect(
        extractErrorDetail(
          failure("GITHUB_TOKENS token for organization 'myorg' is too short"),
        ),
      ).toBe("GITHUB_TOKENS token for organization 'myorg' is too short");
    });

    it("should drop stack frames and deprecation noise", () => {
      const stderr = [
        "Error: boom",
        "    at Object.<anonymous> (/app/index.js:1:1)",
        "DeprecationWarning: fs.lstat is deprecated",
        "Run with --trace-deprecation for details",
      ].join("\n");
      expect(extractErrorDetail(failure("Command failed: cli", { stderr }))).toBe(
        "Error: boom",
      );
    });

    it("should cap the number of lines", () => {
      const stderr = Array.from(
        { length: 8 },
        (_, index) => `line ${index + 1}`,
      ).join("\n");

      expect(extractErrorDetail(failure("Command failed: cli", { stderr }))).toBe(
        "line 1\nline 2\nline 3\nline 4\nline 5",
      );
    });

    it("should cap the length of each line", () => {
      const longLine = "x".repeat(500);

      expect(
        extractErrorDetail(
          failure("Command failed: cli", { stderr: longLine }),
        ),
      ).toBe(`${"x".repeat(300)}...`);
    });

    it("should cap the total length", () => {
      const stderr = Array.from({ length: 5 }, () => "y".repeat(250)).join(
        "\n",
      );

      const detail = extractErrorDetail(
        failure("Command failed: cli", { stderr }),
      );
      expect(detail).toHaveLength(803);
      expect(detail.endsWith("...")).toBe(true);
    });

    it("should keep the maxBuffer message as-is", () => {
      expect(
        extractErrorDetail(
          failure("stdout maxBuffer length exceeded", {
            code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
            stdout: "truncated output",
          }),
        ),
      ).toBe("stdout maxBuffer length exceeded");
    });

    it("should fall back to the exit code when the CLI printed nothing", () => {
      expect(extractErrorDetail(failure("Command failed: cli", { code: 1 }))).toBe(
        "the CLI exited with code 1 and produced no error output",
      );
    });
  });

  describe("extractErrorOutputTail", () => {
    it("should return null for an error without captured output", () => {
      expect(extractErrorOutputTail(new Error("boom"))).toBeNull();
      expect(extractErrorOutputTail("not an error")).toBeNull();
    });

    it("should return the stderr then stdout captured on the error", () => {
      const error = Object.assign(new Error("Command failed"), {
        stdout: "partial stdout",
        stderr: "Error: boom\n",
      });
      expect(extractErrorOutputTail(error)).toBe("Error: boom\npartial stdout");
    });

    it("should walk the cause chain to find the captured output", () => {
      const execError = Object.assign(new Error("Command failed"), {
        stdout: "deep stdout",
      });
      const wrapper = new Error("Qoder task execution failed", {
        cause: execError,
      });
      expect(extractErrorOutputTail(wrapper)).toBe("deep stdout");
    });

    it("should skip empty output and continue down the cause chain", () => {
      const execError = Object.assign(new Error("Command failed"), {
        stderr: "deep stderr",
      });
      const empty = new Error("no output", { cause: execError });
      const wrapper = new Error("wrapped", { cause: empty });
      expect(extractErrorOutputTail(wrapper)).toBe("deep stderr");
    });

    it("should truncate the output to its last maxChars characters", () => {
      const error = Object.assign(new Error("Command failed"), {
        stdout: "x".repeat(30),
      });
      expect(extractErrorOutputTail(error, 10)).toBe(`...${"x".repeat(10)}`);
    });
  });
});
