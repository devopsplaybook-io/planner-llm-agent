import * as fse from "fs-extra";
import * as path from "path";
import type { Dirent, Stats } from "fs";
import { OTelLogger } from "./OTelContext";

const logger = OTelLogger().createModuleLogger("agent");

// Same canonical id rule as isCanonicalTaskId in Agent.ts, duplicated here
// to avoid an import cycle: only such ids are ever turned into paths.
const CANONICAL_TASK_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ACTIVE_RUN_GRACE_MS = 60_000;

// Upper bound of the recursive walk of one candidate directory: an
// unexpectedly large tree is skipped (fail safe) instead of scanning it.
export const DEFAULT_MAX_WALK_ENTRIES = 100_000;

export interface WorkspaceCleanupOptions {
  tmpDir: string;
  dataDir: string;
  commentTaskIds?: string[];
  // Resolved task directories of the running tasks (and any other
  // directory that must never be pruned).
  activeWorkDirs?: string[];
  // Whether the task currently runs or waits for its finalization: its
  // work directory is never pruned.
  isTaskActive?: (taskId: string) => boolean;
  // Live process working directories (listProcessWorkingDirs); null when
  // unavailable, in which case the temporary-directory pruning is skipped
  // and the work directories ignore the cwd guard (fail safe).
  processWorkingDirs?: string[] | null;
  oldestActiveRunStartedAt?: number | null;
  tmpDirMaxAgeMs: number;
  workDirMaxAgeMs: number;
  workDirMaxBytes: number;
  now?: number;
  // Owner uid required for a temporary directory to be managed; defaults
  // to the current process uid (null = unavailable, skips TMP pruning).
  uid?: number | null;
  maxWalkEntries?: number;
}

export interface WorkspaceCleanupResult {
  removedTmpDirs: number;
  freedTmpBytes: number;
  removedWorkDirs: number;
  freedWorkBytes: number;
}

interface TreeStats {
  newestMtimeMs: number;
  sizeBytes: number;
  truncated: boolean;
}

// True when child equals parent or is inside it.
function isSameOrInside(child: string, parent: string): boolean {
  const resolvedChild = path.resolve(child);
  const resolvedParent = path.resolve(parent);
  if (resolvedChild === resolvedParent) {
    return true;
  }
  const relative = path.relative(resolvedParent, resolvedChild);
  return (
    relative.length > 0 &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

function isStrictlyInside(child: string, parent: string): boolean {
  return (
    path.resolve(child) !== path.resolve(parent) &&
    isSameOrInside(child, parent)
  );
}

// Bounded recursive lstat walk (symlinks are not followed): newest mtime and
// total file size of the tree. Returns null when the root cannot be read and
// truncated=true when the entry cap is crossed.
async function walkTree(
  root: string,
  maxEntries: number,
): Promise<TreeStats | null> {
  let newestMtimeMs = 0;
  let sizeBytes = 0;
  let entries = 0;
  let truncated = false;
  let rootReadable = false;

  const visit = async (entryPath: string): Promise<void> => {
    if (truncated) {
      return;
    }
    entries += 1;
    if (entries > maxEntries) {
      truncated = true;
      return;
    }
    let stats: Stats;
    try {
      stats = await fse.lstat(entryPath);
    } catch {
      return;
    }
    rootReadable = true;
    if (stats.mtimeMs > newestMtimeMs) {
      newestMtimeMs = stats.mtimeMs;
    }
    if (!stats.isDirectory()) {
      sizeBytes += stats.size;
      return;
    }
    let children: string[];
    try {
      children = await fse.readdir(entryPath);
    } catch {
      return;
    }
    for (const child of children) {
      if (truncated) {
        return;
      }
      await visit(path.join(entryPath, child));
    }
  };

  await visit(root);
  if (!rootReadable) {
    return null;
  }
  return { newestMtimeMs, sizeBytes, truncated };
}

function resolveUid(options: WorkspaceCleanupOptions): number | null {
  if (options.uid !== undefined) {
    return options.uid;
  }
  if (typeof process.getuid === "function") {
    return process.getuid();
  }
  return null;
}

// Lists the working directories of the live processes by reading the
// /proc/<pid>/cwd symlinks. Returns null when the proc root cannot be read:
// callers then skip the temporary-directory pruning.
export async function listProcessWorkingDirs(
  procRoot: string = "/proc",
): Promise<string[] | null> {
  let entries: string[];
  try {
    entries = await fse.readdir(procRoot);
  } catch {
    return null;
  }
  const dirs: string[] = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) {
      continue;
    }
    try {
      const target = await fse.readlink(path.join(procRoot, entry, "cwd"));
      dirs.push(
        target.endsWith(" (deleted)")
          ? target.slice(0, -" (deleted)".length)
          : target,
      );
    } catch {
      // The process exited or its cwd is unreadable: ignore the entry.
    }
  }
  return dirs;
}

async function pruneTmpDir(
  options: WorkspaceCleanupOptions,
  now: number,
  processWorkingDirs: string[],
  maxWalkEntries: number,
): Promise<{ removed: number; freedBytes: number }> {
  const result = { removed: 0, freedBytes: 0 };
  const { tmpDir, tmpDirMaxAgeMs } = options;
  if (tmpDirMaxAgeMs <= 0) {
    return result;
  }
  const tmpStat = await fse.stat(tmpDir).catch(() => null);
  if (tmpStat === null || !tmpStat.isDirectory()) {
    return result;
  }
  let realTmpRoot: string;
  try {
    realTmpRoot = await fse.realpath(tmpDir);
  } catch {
    return result;
  }
  if (path.resolve(realTmpRoot) === path.parse(path.resolve(realTmpRoot)).root) {
    return result;
  }
  const uid = resolveUid(options);
  if (uid === null) {
    return result;
  }

  const dataPaths = [
    path.resolve(options.dataDir),
    path.resolve(options.dataDir, "tasks"),
  ];
  try {
    dataPaths.push(await fse.realpath(options.dataDir));
  } catch {
    // The data directory may not exist yet: the resolved paths still guard.
  }
  const activeDirs = (options.activeWorkDirs ?? []).map((dir) =>
    path.resolve(dir),
  );
  const cwds = processWorkingDirs.map((dir) => path.resolve(dir));

  let entries: Dirent[];
  try {
    entries = await fse.readdir(tmpDir, { withFileTypes: true });
  } catch {
    return result;
  }

  for (const entry of entries) {
    const entryPath = path.join(tmpDir, entry.name);
    try {
      const stats = await fse.lstat(entryPath).catch(() => null);
      // Real directories only: symlinks are never candidates.
      if (stats === null || !stats.isDirectory()) {
        continue;
      }
      if (stats.uid !== uid) {
        continue;
      }
      // Managed-path rule: only the skills' clone signature (a .git
      // directory or gitdir file) is pruned; other temp caches are left.
      const gitStats = await fse
        .lstat(path.join(entryPath, ".git"))
        .catch(() => null);
      if (
        gitStats === null ||
        !(gitStats.isDirectory() || gitStats.isFile())
      ) {
        continue;
      }
      const realEntry = await fse.realpath(entryPath).catch(() => null);
      if (realEntry === null || !isStrictlyInside(realEntry, realTmpRoot)) {
        continue;
      }
      const resolvedEntry = path.resolve(entryPath);
      const candidates = [resolvedEntry, realEntry];
      // Never touch the data directory (or an ancestor), the task folders
      // or anything inside them.
      if (
        candidates.some((candidate) =>
          dataPaths.some(
            (dataPath) =>
              isSameOrInside(candidate, dataPath) ||
              isSameOrInside(dataPath, candidate),
          ),
        )
      ) {
        continue;
      }
      // In use by a running task: symmetric containment protects the
      // active directory, its ancestors and its descendants.
      if (
        candidates.some((candidate) =>
          activeDirs.some(
            (active) =>
              isSameOrInside(candidate, active) ||
              isSameOrInside(active, candidate),
          ),
        )
      ) {
        continue;
      }
      // In use by another live process: a cwd inside the candidate. A cwd
      // merely containing it (a shell at TMP_DIR) protects nothing.
      if (cwds.some((cwd) => candidates.some((candidate) => isSameOrInside(cwd, candidate)))) {
        continue;
      }
      const walk = await walkTree(entryPath, maxWalkEntries);
      if (walk === null || walk.truncated) {
        continue;
      }
      if (walk.newestMtimeMs > now - tmpDirMaxAgeMs) {
        continue;
      }
      if (
        options.oldestActiveRunStartedAt != null &&
        walk.newestMtimeMs >=
          options.oldestActiveRunStartedAt - ACTIVE_RUN_GRACE_MS
      ) {
        continue;
      }
      await fse.remove(entryPath);
      result.removed += 1;
      result.freedBytes += walk.sizeBytes;
    } catch (error) {
      logger.warn(
        `Failed to prune temporary directory '${entryPath}': ${(error as Error).message}`,
      );
    }
  }
  if (result.removed > 0) {
    logger.info(
      `Pruned ${result.removed} stale temporary workspace(s) in '${tmpDir}' (${result.freedBytes} bytes freed)`,
    );
  }
  return result;
}

async function pruneCommentWorkDirs(
  options: WorkspaceCleanupOptions,
  now: number,
  processWorkingDirs: string[] | null,
  maxWalkEntries: number,
): Promise<{ removed: number; freedBytes: number }> {
  const result = { removed: 0, freedBytes: 0 };
  const { workDirMaxAgeMs, workDirMaxBytes } = options;
  if (workDirMaxAgeMs <= 0 && workDirMaxBytes <= 0) {
    return result;
  }
  const tasksDir = path.join(options.dataDir, "tasks");
  const resolvedTasksDir = path.resolve(tasksDir);
  const activeDirs = (options.activeWorkDirs ?? []).map((dir) =>
    path.resolve(dir),
  );
  const cwds = (processWorkingDirs ?? []).map((dir) => path.resolve(dir));
  const seen = new Set<string>();

  for (const rawId of options.commentTaskIds ?? []) {
    if (!CANONICAL_TASK_ID_PATTERN.test(rawId)) {
      continue;
    }
    const id = rawId.toLowerCase();
    if (seen.has(id)) {
      continue;
    }
    seen.add(id);
    if (options.isTaskActive?.(id)) {
      continue;
    }
    const workDir = path.join(tasksDir, id, "work");
    const resolvedWorkDir = path.resolve(workDir);
    if (!isStrictlyInside(resolvedWorkDir, resolvedTasksDir)) {
      continue;
    }
    if (
      activeDirs.some(
        (active) =>
          isSameOrInside(resolvedWorkDir, active) ||
          isSameOrInside(active, resolvedWorkDir),
      )
    ) {
      continue;
    }
    const stats = await fse.lstat(workDir).catch(() => null);
    // A missing directory, or a symlink standing in for work/, is skipped.
    if (stats === null || !stats.isDirectory()) {
      continue;
    }
    if (cwds.some((cwd) => isSameOrInside(cwd, resolvedWorkDir))) {
      continue;
    }
    const walk = await walkTree(workDir, maxWalkEntries);
    if (walk === null || walk.truncated) {
      continue;
    }
    const stale =
      workDirMaxAgeMs > 0 && walk.newestMtimeMs <= now - workDirMaxAgeMs;
    const oversized =
      workDirMaxBytes > 0 && walk.sizeBytes > workDirMaxBytes;
    if (!stale && !oversized) {
      continue;
    }
    try {
      await fse.remove(workDir);
      result.removed += 1;
      result.freedBytes += walk.sizeBytes;
      const mib = (walk.sizeBytes / (1024 * 1024)).toFixed(1);
      logger.info(
        stale
          ? `Removed stale working directory of comment task '${id}' (${mib} MiB)`
          : `Removed working directory of comment task '${id}' over the size cap (${mib} MiB)`,
      );
    } catch (error) {
      logger.warn(
        `Failed to prune working directory of comment task '${id}': ${(error as Error).message}`,
      );
    }
  }
  return result;
}

// Prunes the agent-managed workspaces: stale temporary clones directly
// under TMP_DIR (real directories owned by the agent uid containing a .git
// entry, unused and older than the age limit) and the work/ directories of
// comment-mode tasks (stale or above the size cap), keeping every other
// task file (documentation, summary, attachments) untouched. Never throws
// to the caller: a failing entry or sweep is logged and skipped.
export async function pruneWorkspaces(
  options: WorkspaceCleanupOptions,
): Promise<WorkspaceCleanupResult> {
  const now = options.now ?? Date.now();
  const maxWalkEntries = options.maxWalkEntries ?? DEFAULT_MAX_WALK_ENTRIES;
  const processWorkingDirs = options.processWorkingDirs ?? null;
  const result: WorkspaceCleanupResult = {
    removedTmpDirs: 0,
    freedTmpBytes: 0,
    removedWorkDirs: 0,
    freedWorkBytes: 0,
  };

  if (Array.isArray(processWorkingDirs)) {
    try {
      const tmp = await pruneTmpDir(
        options,
        now,
        processWorkingDirs,
        maxWalkEntries,
      );
      result.removedTmpDirs = tmp.removed;
      result.freedTmpBytes = tmp.freedBytes;
    } catch (error) {
      logger.error(
        `Temporary workspace cleanup failed: ${(error as Error).message}`,
      );
    }
  }

  try {
    const work = await pruneCommentWorkDirs(
      options,
      now,
      processWorkingDirs,
      maxWalkEntries,
    );
    result.removedWorkDirs = work.removed;
    result.freedWorkBytes = work.freedBytes;
  } catch (error) {
    logger.error(
      `Task work directory cleanup failed: ${(error as Error).message}`,
    );
  }

  return result;
}
