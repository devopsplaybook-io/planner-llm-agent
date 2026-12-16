import { spawn, spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const SCRIPT_PATH = path.resolve(__dirname, "../../scripts/agent-run-clean");
const supported =
  process.platform !== "win32" &&
  spawnSync("setsid", ["--version"], { stdio: "ignore" }).status === 0;

interface RunResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  elapsedMs: number;
}

function runWrapper(
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs = 15000,
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const child = spawn(SCRIPT_PATH, args, {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(
        new Error(
          `agent-run-clean did not finish within ${timeoutMs} ms (stdout: ${stdout}, stderr: ${stderr})`,
        ),
      );
    }, timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({
        code,
        signal,
        stdout,
        stderr,
        elapsedMs: Date.now() - start,
      });
    });
  });
}

function parseEnv(output: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of output.split("\n")) {
    const index = line.indexOf("=");
    if (index > 0) {
      env[line.slice(0, index)] = line.slice(index + 1);
    }
  }
  return env;
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function waitForProcessGone(
  pid: number,
  timeoutMs = 3000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (processExists(pid)) {
    if (Date.now() >= deadline) {
      throw new Error(`process ${pid} is still alive after ${timeoutMs} ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

// Some restricted sandboxes deny every signal syscall with EPERM: detect it
// so the process-termination assertions run wherever signals are allowed.
async function detectSignalSupport(): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn("sleep", ["1"], { stdio: "ignore" });
    let finished = false;
    let signaled = false;
    const finish = (value: boolean) => {
      if (!finished) {
        finished = true;
        resolve(value);
      }
    };
    child.on("error", () => finish(false));
    child.on("exit", () => finish(signaled));
    setTimeout(() => {
      signaled = true;
      try {
        process.kill(child.pid as number, "SIGTERM");
      } catch {
        signaled = false;
        finish(false);
        return;
      }
      setTimeout(() => finish(false), 500);
    }, 100);
  });
}

const describeIfSupported = supported ? describe : describe.skip;

describeIfSupported("scripts/agent-run-clean", () => {
  let tempDir: string;
  let signalsSupported = false;

  const baseEnv = (): NodeJS.ProcessEnv => ({
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: "/tmp/agent-run-clean-home",
    LANG: "C.UTF-8",
    TMPDIR: tempDir,
  });

  const requireSignals = (): boolean => {
    if (!signalsSupported) {
      console.warn(
        "agent-run-clean: process signals are denied in this environment; skipping the termination assertions",
      );
    }
    return signalsSupported;
  };

  beforeAll(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-run-clean-spec-"));
    signalsSupported = await detectSignalSupport();
  });

  afterAll(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("should run the command with only the whitelisted environment", async () => {
    const outerEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: "/tmp/agent-run-clean-home",
      LANG: "C.UTF-8",
      TMPDIR: tempDir,
      NODE_ENV: "production",
      OPENTELEMETRY_COLLECTOR_HTTP_TRACES: "http://collector/traces",
      OPENTELEMETRY_COLLECTOR_HTTP_METRICS: "http://collector/metrics",
      OPENTELEMETRY_COLLECTOR_HTTP_LOGS: "http://collector/logs",
      OPENTELEMETRY_COLLECT_AUTHORIZATION_HEADER: "Bearer secret",
      NOTIFICATIONS_API: "http://notifications",
      NOTIFICATIONS_TOKEN: "notifications-token",
      PLANNER_API_KEY: "planner-key",
      CUSTOM_VARIABLE: "custom-value",
    };
    const result = await runWrapper(["--", "env"], outerEnv);

    expect(result.code).toBe(0);
    const childEnv = parseEnv(result.stdout);
    expect(childEnv.PATH).toBe(outerEnv.PATH);
    expect(childEnv.HOME).toBe(outerEnv.HOME);
    expect(childEnv.LANG).toBe("C.UTF-8");
    expect(childEnv.TMPDIR).toBe(tempDir);
    expect(childEnv.NODE_ENV).toBe("test");
    for (const forbidden of [
      "OPENTELEMETRY_COLLECTOR_HTTP_TRACES",
      "OPENTELEMETRY_COLLECTOR_HTTP_METRICS",
      "OPENTELEMETRY_COLLECTOR_HTTP_LOGS",
      "OPENTELEMETRY_COLLECT_AUTHORIZATION_HEADER",
      "NOTIFICATIONS_API",
      "NOTIFICATIONS_TOKEN",
      "PLANNER_API_KEY",
      "CUSTOM_VARIABLE",
    ]) {
      expect(childEnv).not.toHaveProperty(forbidden);
    }
    const allowed = new Set([
      "PATH",
      "HOME",
      "LANG",
      "TMPDIR",
      "NODE_ENV",
      "PWD",
      "SHLVL",
      "_",
      "OLDPWD",
    ]);
    expect(Object.keys(childEnv).filter((key) => !allowed.has(key))).toEqual([]);
  });

  it("should propagate the command exit code", async () => {
    const result = await runWrapper(["--", "sh", "-c", "exit 7"], baseEnv());
    expect(result.code).toBe(7);
  });

  it(
    "should terminate leftover background processes when the command exits",
    async () => {
      if (!requireSignals()) return;
      const pidFile = path.join(tempDir, "leftover.pid");
      const result = await runWrapper(
        [
          "--",
          "sh",
          "-c",
          'sleep 30 >/dev/null 2>&1 & echo $! > "$1"; exit 0',
          "_",
          pidFile,
        ],
        baseEnv(),
        10000,
      );

      expect(result.code).toBe(0);
      expect(result.elapsedMs).toBeLessThan(3000);
      const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
      expect(pid).toBeGreaterThan(0);
      await waitForProcessGone(pid);
    },
    15000,
  );

  it(
    "should exit 124 on timeout and terminate the command process group",
    async () => {
      if (!requireSignals()) return;
      const pidFile = path.join(tempDir, "timeout.pid");
      const result = await runWrapper(
        [
          "--timeout",
          "1",
          "--",
          "sh",
          "-c",
          'echo $$ > "$1"; exec sleep 30',
          "_",
          pidFile,
        ],
        baseEnv(),
        10000,
      );

      expect(result.code).toBe(124);
      expect(result.elapsedMs).toBeLessThan(5000);
      expect(result.elapsedMs).toBeGreaterThanOrEqual(900);
      const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
      expect(pid).toBeGreaterThan(0);
      await waitForProcessGone(pid);
    },
    15000,
  );

  it(
    "should escalate to SIGKILL when the command ignores SIGTERM",
    async () => {
      if (!requireSignals()) return;
      const pidFile = path.join(tempDir, "ignore-term.pid");
      const result = await runWrapper(
        [
          "--timeout",
          "1",
          "--grace",
          "0.2",
          "--",
          "sh",
          "-c",
          `echo $$ > "$1"; trap '' TERM; sleep 30`,
          "_",
          pidFile,
        ],
        baseEnv(),
        10000,
      );

      expect(result.code).toBe(124);
      // The timeout fired at ~1s, but SIGTERM is ignored: the group is only
      // killed after the 0.2s grace period.
      expect(result.elapsedMs).toBeGreaterThanOrEqual(1100);
      expect(result.elapsedMs).toBeLessThan(5000);
      const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
      expect(pid).toBeGreaterThan(0);
      await waitForProcessGone(pid);
    },
    15000,
  );

  it(
    "should clean up the process group when the wrapper receives SIGTERM",
    async () => {
      if (!requireSignals()) return;
      const pidFile = path.join(tempDir, "wrapper-term.pid");
      const child = spawn(
        SCRIPT_PATH,
        [
          "--",
          "sh",
          "-c",
          'echo $$ > "$1"; exec sleep 30',
          "_",
          pidFile,
        ],
        { env: baseEnv(), stdio: ["ignore", "ignore", "ignore"] },
      );
      const exited = new Promise<{
        code: number | null;
        signal: NodeJS.Signals | null;
      }>((resolve) => {
        child.on("close", (code, signal) => resolve({ code, signal }));
      });

      const deadline = Date.now() + 5000;
      while (!fs.existsSync(pidFile) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(fs.existsSync(pidFile)).toBe(true);
      const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
      expect(pid).toBeGreaterThan(0);

      child.kill("SIGTERM");
      const result = await exited;
      expect(result.code).toBe(143);
      await waitForProcessGone(pid);
    },
    15000,
  );
});
