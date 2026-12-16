import { execFile } from "child_process";
import type { ChildProcess, ExecException, ExecFileOptionsWithStringEncoding } from "child_process";

export interface ExecFileError extends Error {
  code?: string | number;
  killed?: boolean;
  signal?: string;
  stderr?: string;
  stdout?: string;
}

export interface RunCliOptions extends ExecFileOptionsWithStringEncoding {
  // POSIX only: run the command as its own process-group leader and, when
  // the timeout expires, kill the whole process group (SIGTERM, then
  // SIGKILL after a grace period) so spawned children do not survive the
  // timeout. Requires 'timeout' to be set.
  killProcessGroup?: boolean;
  // Content written to the command's stdin before its output is collected:
  // stdin is the shell-free way to feed secret values (e.g. the GPG
  // passphrase) to argument-array commands.
  input?: string;
  // Aborting the run: when the signal aborts, the command is killed (the
  // whole process group when killProcessGroup is set, the direct child
  // otherwise) and the promise rejects with a CliAbortedError. An already
  // aborted signal rejects the promise without spawning the command.
  abortSignal?: AbortSignal;
}

// Grace period between the SIGTERM and the SIGKILL sent to an aborted
// process group, so a SIGTERM-trapping CLI can still shut down cleanly.
export const PROCESS_GROUP_KILL_GRACE_MS = 10000;

// Environment variable prefixes stripped from every child process: the
// agent's own live observability configuration (collector endpoints and
// authorization header) and the notifications credentials it never uses
// must not leak into task CLIs, shells, git/gh or test runs.
export const CHILD_ENV_STRIPPED_PREFIXES = [
  "OPENTELEMETRY_",
  "NOTIFICATIONS_",
];

/**
 * Builds the environment handed to a spawned child process: a copy of the
 * parent environment (or the provided base) without the agent-only variable
 * prefixes. The parent process.env is left untouched so the agent keeps its
 * own OpenTelemetry configuration.
 */
export function buildChildEnv(
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined) {
      continue;
    }
    const upper = key.toUpperCase();
    if (CHILD_ENV_STRIPPED_PREFIXES.some((prefix) => upper.startsWith(prefix))) {
      continue;
    }
    env[key] = value;
  }
  return env;
}

function resolveChildEnv(provided?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (provided === undefined) {
    return buildChildEnv();
  }
  return { ...buildChildEnv(), ...buildChildEnv(provided) };
}

/**
 * Error rejecting an aborted CLI run (user-requested abort through an
 * AbortSignal). Carrying a dedicated name lets the callers tell an abort
 * apart from a timeout or a CLI failure without unwrapping causes.
 */
export class CliAbortedError extends Error {
  constructor(message: string = "Command aborted") {
    super(message);
    this.name = "CliAbortedError";
  }
}

export function isCliAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "CliAbortedError";
}

// Process groups of the detached CLI runs currently alive: registered when
// the run starts, deregistered when its execFile callback settles. The
// graceful shutdown walks this registry so no spawned CLI (or its spawned
// children) survives the agent process.
const liveProcessGroups = new Set<number>();

/**
 * Terminates every live CLI process group: SIGTERM first, then — for the
 * groups still alive after the grace period — SIGKILL. Resolves once every
 * group is gone or the grace period has elapsed. Used at shutdown so a
 * container stop does not leave coding-agent processes running.
 */
export function terminateLiveProcessGroups(graceMs: number): Promise<void> {
  if (liveProcessGroups.size === 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    for (const pgid of liveProcessGroups) {
      signalProcessGroup(pgid, "SIGTERM");
    }
    const deadline = Date.now() + graceMs;
    const poll = setInterval(() => {
      if (liveProcessGroups.size === 0) {
        clearInterval(poll);
        resolve();
        return;
      }
      if (Date.now() >= deadline) {
        clearInterval(poll);
        for (const pgid of liveProcessGroups) {
          signalProcessGroup(pgid, "SIGKILL");
        }
        resolve();
      }
    }, 50);
    // Never keep the event loop alive just for the shutdown wait.
    poll.unref();
  });
}

/**
 * Run an external CLI command and capture its output.
 *
 * Uses an explicit promise wrapper around execFile (instead of promisify) so
 * the semantics stay identical to the real callback API, including when the
 * execFile function is replaced by a test mock.
 */
export function runCli(
  command: string,
  args: string[],
  options: RunCliOptions,
): Promise<{ stdout: string; stderr: string }> {
  // An already aborted signal rejects without spawning the command.
  if (options.abortSignal?.aborted) {
    return Promise.reject(new CliAbortedError());
  }
  if (
    options.killProcessGroup === true &&
    process.platform !== "win32" &&
    typeof options.timeout === "number" &&
    options.timeout > 0
  ) {
    return runCliWithProcessGroupKill(command, args, options);
  }
  const execOptions = { ...options };
  delete execOptions.killProcessGroup;
  const input = execOptions.input;
  delete execOptions.input;
  const abortSignal = execOptions.abortSignal;
  delete execOptions.abortSignal;
  execOptions.env = resolveChildEnv(options.env);
  return new Promise((resolve, reject) => {
    let aborted = false;
    const child = execFile(command, args, execOptions, (error, stdout, stderr) => {
      if (aborted) {
        reject(new CliAbortedError());
      } else if (error) {
        reject(attachCliOutput(error, stdout, stderr));
      } else {
        resolve({ stdout: stdout, stderr: stderr });
      }
    });
    if (input !== undefined) {
      writeToStdin(child, input);
    }
    if (abortSignal) {
      abortSignal.addEventListener(
        "abort",
        () => {
          aborted = true;
          child.kill("SIGTERM");
        },
        { once: true },
      );
    }
  });
}

// Writes the stdin content and closes the pipe. A child that exits before
// consuming the input (EPIPE) must not crash the process: the command
// result is the authority on the failure.
function writeToStdin(child: ChildProcess, input: string): void {
  child.stdin?.on("error", () => undefined);
  child.stdin?.end(input);
}

// Node's execFile does not attach the captured output to the error handed
// to the callback (verified on Node 26): without them the error detail can
// only fall back to the 'Command failed: <full argv>' message, which embeds
// the whole prompt. Attach them when the error does not carry them already.
function attachCliOutput<T extends ExecException>(
  error: T,
  stdout: string,
  stderr: string,
): T {
  if (error.stdout === undefined) {
    error.stdout = stdout;
  }
  if (error.stderr === undefined) {
    error.stderr = stderr;
  }
  return error;
}

/**
 * runCli with the process-group kill behavior: the command is spawned
 * detached (POSIX: it becomes the leader of its own process group) and the
 * timeout is implemented here instead of by execFile's built-in one, which
 * only signals the direct child and lets spawned grandchildren survive.
 */
function runCliWithProcessGroupKill(
  command: string,
  args: string[],
  options: RunCliOptions,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    let timedOut = false;
    let aborted = false;
    let terminateTimer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    let abortKillTimer: NodeJS.Timeout | undefined;

    const clearTimers = () => {
      if (terminateTimer) {
        clearTimeout(terminateTimer);
        terminateTimer = undefined;
      }
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
      if (abortKillTimer) {
        clearTimeout(abortKillTimer);
        abortKillTimer = undefined;
      }
    };

    const execOptions = { ...options };
    delete execOptions.killProcessGroup;
    // The timeout is implemented above with the process-group kill, so it
    // must not be handed to execFile as well.
    delete execOptions.timeout;
    const input = execOptions.input;
    delete execOptions.input;
    const abortSignal = execOptions.abortSignal;
    delete execOptions.abortSignal;
    execOptions.env = resolveChildEnv(options.env);
    // 'detached' is accepted by execFile at runtime (the options are
    // forwarded to spawn) but is missing from its TypeScript overloads.
    // The callback reads the pid through a holder: it can fire
    // synchronously (before the registration below runs).
    let pid: number | undefined;
    let settled = false;
    const child = execFile(
      command,
      args,
      { ...execOptions, detached: true } as ExecFileOptionsWithStringEncoding,
      (error, stdout, stderr) => {
        settled = true;
        clearTimers();
        if (typeof pid === "number") {
          liveProcessGroups.delete(pid);
        }
        if (aborted) {
          reject(new CliAbortedError());
          return;
        }
        if (timedOut) {
          // Preserve the killed-by-timeout semantics of execFile's built-in
          // timeout so callers keep reporting a timeout error.
          const timeoutError = (error ??
            new Error(
              `Command timed out after ${options.timeout} ms`,
            )) as ExecFileError;
          timeoutError.killed = true;
          reject(timeoutError);
          return;
        }
        const settle = () => {
          if (error) {
            reject(attachCliOutput(error, stdout, stderr));
          } else {
            resolve({ stdout: stdout, stderr: stderr });
          }
        };
        // Whatever the CLI left behind in its process group (background dev
        // servers, watchers, browsers) is terminated before the run settles.
        if (typeof pid === "number") {
          terminateProcessGroup(pid, PROCESS_GROUP_KILL_GRACE_MS).then(
            settle,
            settle,
          );
        } else {
          settle();
        }
      },
    );
    if (input !== undefined) {
      writeToStdin(child, input);
    }
    // When the run already settled synchronously there is nothing left to
    // register or arm.
    if (!settled && typeof child.pid === "number") {
      const pgid: number = child.pid;
      pid = pgid;
      liveProcessGroups.add(pgid);
      terminateTimer = setTimeout(() => {
        timedOut = true;
        signalProcessGroup(pgid, "SIGTERM");
        killTimer = setTimeout(() => {
          signalProcessGroup(pgid, "SIGKILL");
        }, PROCESS_GROUP_KILL_GRACE_MS);
        killTimer.unref();
      }, options.timeout);
      terminateTimer.unref();
      // The abort kills the whole process group too (SIGTERM, then SIGKILL
      // after the grace period), so the CLI children cannot survive the
      // user-requested cancellation either.
      abortSignal?.addEventListener(
        "abort",
        () => {
          if (settled) {
            return;
          }
          aborted = true;
          signalProcessGroup(pgid, "SIGTERM");
          abortKillTimer = setTimeout(() => {
            signalProcessGroup(pgid, "SIGKILL");
          }, PROCESS_GROUP_KILL_GRACE_MS);
          abortKillTimer.unref();
        },
        { once: true },
      );
    }
  });
}

// Signals a whole process group; a missing group (already exited) or a
// permission error is tolerated. Pids 0 and 1 are not valid process-group
// targets (a negative pid of -1 would signal every process).
function signalProcessGroup(pid: number, signal: NodeJS.Signals): void {
  if (!Number.isInteger(pid) || pid <= 1) {
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    // Nothing more to do: the process group is already gone or cannot be
    // signaled.
  }
}

// True when at least one process is still a member of the group. A missing
// group (ESRCH) is gone; EPERM still means the group exists.
function isProcessGroupAlive(pgid: number): boolean {
  if (!Number.isInteger(pgid) || pgid <= 1) {
    return false;
  }
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

// Terminates the remaining members of a process group: SIGTERM first, then
// SIGKILL once the grace period elapsed without the group disappearing.
// Resolves as soon as the group is gone or right after the SIGKILL is sent.
function terminateProcessGroup(pgid: number, graceMs: number): Promise<void> {
  if (!isProcessGroupAlive(pgid)) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    signalProcessGroup(pgid, "SIGTERM");
    const deadline = Date.now() + graceMs;
    const poll = setInterval(() => {
      if (!isProcessGroupAlive(pgid)) {
        clearInterval(poll);
        resolve();
        return;
      }
      if (Date.now() >= deadline) {
        clearInterval(poll);
        signalProcessGroup(pgid, "SIGKILL");
        resolve();
      }
    }, 50);
    poll.unref();
  });
}

// Maximum size of the error detail posted on a task: it must survive the
// failure-comment truncation (see Agent.buildFailureComment) so the real
// error line is never cut off.
const ERROR_DETAIL_MAX_LINES = 5;
const ERROR_DETAIL_MAX_LINE_LENGTH = 300;
const ERROR_DETAIL_MAX_LENGTH = 800;

/**
 * Extract the most relevant lines from a failed CLI execution for logging.
 * The captured stderr then stdout output is preferred; without output the
 * error message is used, minus its 'Command failed: <full argv>' header
 * (which embeds the whole prompt and is never an error detail).
 */
export function extractErrorDetail(error: ExecFileError): string {
  if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
    return error.message;
  }
  const output = [error.stderr, error.stdout]
    .filter((value) => value && value.trim().length > 0)
    .join("\n");
  const source =
    output.length > 0 ? output : stripCommandFailedHeader(error.message);
  const lines = source
    .split("\n")
    .map((line) => line.trim())
    .filter(
      (line) =>
        line.length > 0 &&
        !line.startsWith("at ") &&
        !line.startsWith("DeprecationWarning") &&
        !line.includes("--trace-deprecation"),
    )
    .slice(0, ERROR_DETAIL_MAX_LINES)
    .map((line) =>
      line.length > ERROR_DETAIL_MAX_LINE_LENGTH
        ? `${line.slice(0, ERROR_DETAIL_MAX_LINE_LENGTH)}...`
        : line,
    );
  const detail = lines.join("\n");
  if (detail.length > ERROR_DETAIL_MAX_LENGTH) {
    return `${detail.slice(0, ERROR_DETAIL_MAX_LENGTH)}...`;
  }
  return detail.length > 0
    ? detail
    : `the CLI exited with code ${error.code === undefined ? "unknown" : String(error.code)} and produced no error output`;
}

// Node's execFile builds the message as 'Command failed: <full argv>'
// followed by the captured stderr; only the text after the header line is
// an error detail.
function stripCommandFailedHeader(message: string): string {
  const lines = message.split("\n");
  if (lines[0]?.startsWith("Command failed:")) {
    return lines.slice(1).join("\n");
  }
  return message;
}

/**
 * Extracts the tail of the CLI output captured by a failed run, walking the
 * error cause chain (the wrapping layers keep the exec error as their
 * cause). Returns the captured stderr then stdout, truncated to its last
 * 'maxChars' characters, or null when no output was captured. Used to
 * salvage the latest CLI state into the failure comment posted on a task.
 */
export function extractErrorOutputTail(
  error: unknown,
  maxChars = 1000,
): string | null {
  let current = error;
  for (let depth = 0; current instanceof Error && depth < 5; depth++) {
    const execError = current as ExecFileError;
    const output = [execError.stderr, execError.stdout]
      .filter(
        (value) => typeof value === "string" && value.trim().length > 0,
      )
      .map((value) => (value as string).trim())
      .join("\n")
      .trim();
    if (output.length > 0) {
      return output.length > maxChars
        ? `...${output.slice(-maxChars)}`
        : output;
    }
    current = (current as Error).cause;
  }
  return null;
}
