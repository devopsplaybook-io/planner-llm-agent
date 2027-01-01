import * as fse from "fs-extra";
import * as os from "os";
import * as path from "path";
import {
  WorkspaceCleanupOptions,
  listProcessWorkingDirs,
  pruneWorkspaces,
} from "./WorkspaceCleanup";

const HOUR_MS = 3_600_000;
const TASK_A = "11111111-1111-4111-8111-111111111111";
const TASK_B = "22222222-2222-4222-8222-222222222222";

describe("WorkspaceCleanup", () => {
  let root: string;
  let tmpDir: string;
  let dataDir: string;
  let procRoot: string;
  let now: number;

  const ageTree = async (dir: string, mtime: Date): Promise<void> => {
    const entries = await fse.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const entryPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await ageTree(entryPath, mtime);
      } else if (!entry.isSymbolicLink()) {
        await fse.utimes(entryPath, mtime, mtime);
      }
    }
    await fse.utimes(dir, mtime, mtime);
  };

  const makeClone = async (
    parentDir: string,
    name: string,
    options: {
      git?: "dir" | "file" | null;
      ageHours?: number;
    } = {},
  ): Promise<string> => {
    const cloneDir = path.join(parentDir, name);
    await fse.ensureDir(cloneDir);
    if (options.git !== null) {
      if (options.git === "file") {
        await fse.writeFile(
          path.join(cloneDir, ".git"),
          "gitdir: /somewhere/else\n",
        );
      } else {
        await fse.ensureDir(path.join(cloneDir, ".git"));
        await fse.writeFile(
          path.join(cloneDir, ".git", "HEAD"),
          "ref: refs/heads/main\n",
        );
      }
    }
    await fse.writeFile(path.join(cloneDir, "file.txt"), "content\n");
    if (options.ageHours !== undefined) {
      const mtime = new Date(now - options.ageHours * HOUR_MS);
      await ageTree(cloneDir, mtime);
    }
    return cloneDir;
  };

  const makeTaskFiles = async (
    taskId: string,
    options: { ageHours?: number; content?: string } = {},
  ): Promise<{ taskDir: string; workDir: string }> => {
    const taskDir = path.join(dataDir, "tasks", taskId);
    const workDir = path.join(taskDir, "work");
    await fse.ensureDir(path.join(workDir, "project"));
    await fse.writeFile(
      path.join(workDir, "project", "output.txt"),
      options.content ?? "work output",
    );
    await fse.writeFile(
      path.join(taskDir, `${taskId}-Agent.md`),
      "# Task\n",
    );
    await fse.writeFile(
      path.join(taskDir, `${taskId}-Agent-Summary.md`),
      "Summary\n",
    );
    await fse.ensureDir(path.join(taskDir, "attachments"));
    await fse.writeFile(
      path.join(taskDir, "attachments", "file.txt"),
      "attachment\n",
    );
    if (options.ageHours !== undefined) {
      const mtime = new Date(now - options.ageHours * HOUR_MS);
      await ageTree(workDir, mtime);
    }
    return { taskDir, workDir };
  };

  const baseOptions = (
    overrides: Partial<WorkspaceCleanupOptions> = {},
  ): WorkspaceCleanupOptions => ({
    tmpDir,
    dataDir,
    processWorkingDirs: [],
    tmpDirMaxAgeMs: 24 * HOUR_MS,
    workDirMaxAgeMs: 24 * HOUR_MS,
    workDirMaxBytes: 1024 * 1024,
    now,
    ...overrides,
  });

  beforeEach(async () => {
    root = await fse.mkdtemp(path.join(os.tmpdir(), "workspace-cleanup-"));
    tmpDir = path.join(root, "tmp");
    dataDir = path.join(root, "data");
    procRoot = path.join(root, "proc");
    await fse.ensureDir(tmpDir);
    await fse.ensureDir(dataDir);
    await fse.ensureDir(procRoot);
    now = Date.now();
  });

  afterEach(async () => {
    await fse.remove(root);
  });

  describe("temporary directory pruning", () => {
    it("removes a stale clone and keeps a recent one", async () => {
      const stale = await makeClone(tmpDir, "stale", { ageHours: 48 });
      const recent = await makeClone(tmpDir, "recent");

      const result = await pruneWorkspaces(baseOptions());

      expect(result.removedTmpDirs).toBe(1);
      expect(await fse.pathExists(stale)).toBe(false);
      expect(await fse.pathExists(recent)).toBe(true);
    });

    it("accepts a gitdir file as the .git entry of a clone", async () => {
      const stale = await makeClone(tmpDir, "worktree", {
        git: "file",
        ageHours: 48,
      });

      const result = await pruneWorkspaces(baseOptions());

      expect(result.removedTmpDirs).toBe(1);
      expect(await fse.pathExists(stale)).toBe(false);
    });

    it("keeps an old directory without a .git entry", async () => {
      const cache = path.join(tmpDir, "node-compile-cache");
      await fse.ensureDir(cache);
      await fse.writeFile(path.join(cache, "cache.bin"), "cached");
      await ageTree(cache, new Date(now - 48 * HOUR_MS));

      const result = await pruneWorkspaces(baseOptions());

      expect(result.removedTmpDirs).toBe(0);
      expect(await fse.pathExists(cache)).toBe(true);
    });

    it("keeps an old clone with a recent deep file", async () => {
      const clone = await makeClone(tmpDir, "touched", { ageHours: 48 });
      await fse.writeFile(path.join(clone, ".git", "new-file"), "fresh");

      const result = await pruneWorkspaces(baseOptions());

      expect(result.removedTmpDirs).toBe(0);
      expect(await fse.pathExists(clone)).toBe(true);
    });

    it("keeps a directory of another owner", async () => {
      const clone = await makeClone(tmpDir, "foreign", { ageHours: 48 });
      const currentUid = process.getuid?.() ?? 0;

      const result = await pruneWorkspaces(
        baseOptions({ uid: currentUid + 1 }),
      );

      expect(result.removedTmpDirs).toBe(0);
      expect(await fse.pathExists(clone)).toBe(true);
    });

    it("skips the temporary pruning when the owner uid is unavailable", async () => {
      const clone = await makeClone(tmpDir, "unknown-uid", { ageHours: 48 });

      const result = await pruneWorkspaces(baseOptions({ uid: null }));

      expect(result.removedTmpDirs).toBe(0);
      expect(await fse.pathExists(clone)).toBe(true);
    });

    it("keeps a symlink and its target", async () => {
      const targetRoot = path.join(root, "outside");
      await fse.ensureDir(targetRoot);
      const target = await makeClone(targetRoot, "target", { ageHours: 48 });
      const link = path.join(tmpDir, "link");
      await fse.symlink(target, link);

      const result = await pruneWorkspaces(baseOptions());

      expect(result.removedTmpDirs).toBe(0);
      expect(await fse.pathExists(target)).toBe(true);
      expect(await fse.lstat(link)).toBeDefined();
    });

    it("keeps a clone containing an active work directory", async () => {
      const clone = await makeClone(tmpDir, "active", { ageHours: 48 });

      const result = await pruneWorkspaces(
        baseOptions({
          activeWorkDirs: [path.join(clone, "work")],
        }),
      );

      expect(result.removedTmpDirs).toBe(0);
      expect(await fse.pathExists(clone)).toBe(true);
    });

    it("keeps a clone inside an active work directory", async () => {
      const clone = await makeClone(tmpDir, "nested", { ageHours: 48 });

      const result = await pruneWorkspaces(
        baseOptions({ activeWorkDirs: [tmpDir] }),
      );

      expect(result.removedTmpDirs).toBe(0);
      expect(await fse.pathExists(clone)).toBe(true);
    });

    it("keeps a clone used as cwd by a live process", async () => {
      const clone = await makeClone(tmpDir, "busy", { ageHours: 48 });

      const result = await pruneWorkspaces(
        baseOptions({
          processWorkingDirs: [path.join(clone, "subdir")],
        }),
      );

      expect(result.removedTmpDirs).toBe(0);
      expect(await fse.pathExists(clone)).toBe(true);
    });

    it("does not let a cwd at TMP_DIR protect every clone", async () => {
      const clone = await makeClone(tmpDir, "old", { ageHours: 48 });

      const result = await pruneWorkspaces(
        baseOptions({ processWorkingDirs: [tmpDir] }),
      );

      expect(result.removedTmpDirs).toBe(1);
      expect(await fse.pathExists(clone)).toBe(false);
    });

    it("protects a clone touched after the oldest active run started", async () => {
      const touchedDuringRun = await makeClone(tmpDir, "during-run", {
        ageHours: 30,
      });
      const beforeRun = await makeClone(tmpDir, "before-run", {
        ageHours: 50,
      });
      const oldestActiveRunStartedAt = now - 48 * HOUR_MS;

      const result = await pruneWorkspaces(
        baseOptions({ oldestActiveRunStartedAt }),
      );

      expect(result.removedTmpDirs).toBe(1);
      expect(await fse.pathExists(touchedDuringRun)).toBe(true);
      expect(await fse.pathExists(beforeRun)).toBe(false);
    });

    it("disables the pruning when the max age is 0", async () => {
      const clone = await makeClone(tmpDir, "stale", { ageHours: 48 });

      const result = await pruneWorkspaces(baseOptions({ tmpDirMaxAgeMs: 0 }));

      expect(result.removedTmpDirs).toBe(0);
      expect(await fse.pathExists(clone)).toBe(true);
    });

    it("skips the temporary pruning when the process cwd scan is unavailable", async () => {
      const clone = await makeClone(tmpDir, "stale", { ageHours: 48 });

      const result = await pruneWorkspaces(
        baseOptions({ processWorkingDirs: null }),
      );

      expect(result.removedTmpDirs).toBe(0);
      expect(await fse.pathExists(clone)).toBe(true);
    });

    it("never prunes when TMP_DIR resolves to the filesystem root", async () => {
      await makeClone(tmpDir, "stale", { ageHours: 48 });

      const result = await pruneWorkspaces(baseOptions({ tmpDir: "/" }));

      expect(result.removedTmpDirs).toBe(0);
      expect(await fse.pathExists(path.join(tmpDir, "stale"))).toBe(true);
    });

    it("skips candidates equal to, inside or containing DATA_DIR", async () => {
      // Candidate equal to DATA_DIR.
      const equalTmp = path.join(root, "tmp-equal");
      await fse.ensureDir(equalTmp);
      const equalClone = await makeClone(equalTmp, "equal", { ageHours: 48 });
      const equalResult = await pruneWorkspaces(
        baseOptions({ tmpDir: equalTmp, dataDir: equalClone }),
      );
      expect(equalResult.removedTmpDirs).toBe(0);
      expect(await fse.pathExists(equalClone)).toBe(true);

      // Candidate containing DATA_DIR.
      const ancestorTmp = path.join(root, "tmp-ancestor");
      await fse.ensureDir(ancestorTmp);
      const ancestorClone = await makeClone(ancestorTmp, "ancestor", {
        ageHours: 48,
      });
      const ancestorResult = await pruneWorkspaces(
        baseOptions({
          tmpDir: ancestorTmp,
          dataDir: path.join(ancestorClone, "data"),
        }),
      );
      expect(ancestorResult.removedTmpDirs).toBe(0);
      expect(await fse.pathExists(ancestorClone)).toBe(true);

      // Candidate inside DATA_DIR.
      const insideTmp = path.join(root, "tmp-inside");
      await fse.ensureDir(insideTmp);
      const insideClone = await makeClone(insideTmp, "inside", {
        ageHours: 48,
      });
      const insideResult = await pruneWorkspaces(
        baseOptions({ tmpDir: insideTmp, dataDir: insideTmp }),
      );
      expect(insideResult.removedTmpDirs).toBe(0);
      expect(await fse.pathExists(insideClone)).toBe(true);
    });

    it("skips a candidate whose walk crosses the entry cap", async () => {
      const clone = await makeClone(tmpDir, "large", { ageHours: 48 });
      for (let i = 0; i < 5; i++) {
        await fse.writeFile(path.join(clone, `file-${i}.txt`), "x");
      }
      await ageTree(clone, new Date(now - 48 * HOUR_MS));

      const result = await pruneWorkspaces(
        baseOptions({ maxWalkEntries: 2 }),
      );

      expect(result.removedTmpDirs).toBe(0);
      expect(await fse.pathExists(clone)).toBe(true);
    });
  });

  describe("comment-mode work directory pruning", () => {
    it("removes a stale work directory while keeping the task files", async () => {
      const { taskDir, workDir } = await makeTaskFiles(TASK_A, {
        ageHours: 48,
      });

      const result = await pruneWorkspaces(
        baseOptions({ commentTaskIds: [TASK_A] }),
      );

      expect(result.removedWorkDirs).toBe(1);
      expect(await fse.pathExists(workDir)).toBe(false);
      expect(
        await fse.pathExists(path.join(taskDir, `${TASK_A}-Agent.md`)),
      ).toBe(true);
      expect(
        await fse.pathExists(path.join(taskDir, `${TASK_A}-Agent-Summary.md`)),
      ).toBe(true);
      expect(
        await fse.pathExists(path.join(taskDir, "attachments", "file.txt")),
      ).toBe(true);
    });

    it("keeps a recent and small work directory", async () => {
      const { workDir } = await makeTaskFiles(TASK_A);

      const result = await pruneWorkspaces(
        baseOptions({ commentTaskIds: [TASK_A] }),
      );

      expect(result.removedWorkDirs).toBe(0);
      expect(await fse.pathExists(workDir)).toBe(true);
    });

    it("removes a recent work directory above the size cap", async () => {
      const { workDir } = await makeTaskFiles(TASK_A, {
        content: "x".repeat(2048),
      });

      const result = await pruneWorkspaces(
        baseOptions({
          commentTaskIds: [TASK_A],
          workDirMaxBytes: 1024,
        }),
      );

      expect(result.removedWorkDirs).toBe(1);
      expect(await fse.pathExists(workDir)).toBe(false);
    });

    it("keeps the work directory of an active task", async () => {
      const { workDir } = await makeTaskFiles(TASK_A, { ageHours: 48 });

      const activeCallback = await pruneWorkspaces(
        baseOptions({
          commentTaskIds: [TASK_A],
          isTaskActive: (taskId) => taskId === TASK_A,
        }),
      );
      expect(activeCallback.removedWorkDirs).toBe(0);
      expect(await fse.pathExists(workDir)).toBe(true);

      const activeDir = await pruneWorkspaces(
        baseOptions({
          commentTaskIds: [TASK_A],
          activeWorkDirs: [path.join(dataDir, "tasks", TASK_A)],
        }),
      );
      expect(activeDir.removedWorkDirs).toBe(0);
      expect(await fse.pathExists(workDir)).toBe(true);

      const cwdInside = await pruneWorkspaces(
        baseOptions({
          commentTaskIds: [TASK_A],
          processWorkingDirs: [path.join(workDir, "project")],
        }),
      );
      expect(cwdInside.removedWorkDirs).toBe(0);
      expect(await fse.pathExists(workDir)).toBe(true);
    });

    it("leaves the work directory of a non-comment task untouched", async () => {
      const { workDir } = await makeTaskFiles(TASK_B, { ageHours: 48 });

      const result = await pruneWorkspaces(
        baseOptions({ commentTaskIds: [TASK_A] }),
      );

      expect(result.removedWorkDirs).toBe(0);
      expect(await fse.pathExists(workDir)).toBe(true);
    });

    it("skips invalid and duplicate task ids", async () => {
      const { workDir } = await makeTaskFiles(TASK_A, { ageHours: 48 });

      const result = await pruneWorkspaces(
        baseOptions({
          commentTaskIds: [
            "../escape",
            "not-a-uuid",
            TASK_A.toUpperCase(),
            TASK_A,
          ],
        }),
      );

      expect(result.removedWorkDirs).toBe(1);
      expect(await fse.pathExists(workDir)).toBe(false);
    });

    it("skips a symlinked work directory and keeps its target", async () => {
      const taskDir = path.join(dataDir, "tasks", TASK_A);
      await fse.ensureDir(taskDir);
      const target = path.join(root, "work-target");
      await fse.ensureDir(target);
      await fse.writeFile(path.join(target, "output.txt"), "keep");
      await ageTree(target, new Date(now - 48 * HOUR_MS));
      await fse.symlink(target, path.join(taskDir, "work"));

      const result = await pruneWorkspaces(
        baseOptions({ commentTaskIds: [TASK_A] }),
      );

      expect(result.removedWorkDirs).toBe(0);
      expect(await fse.pathExists(path.join(target, "output.txt"))).toBe(true);
      expect(await fse.lstat(path.join(taskDir, "work"))).toBeDefined();
    });

    it("disables the work directory pruning when both limits are 0", async () => {
      const { workDir } = await makeTaskFiles(TASK_A, {
        ageHours: 48,
        content: "x".repeat(2048),
      });

      const result = await pruneWorkspaces(
        baseOptions({
          commentTaskIds: [TASK_A],
          workDirMaxAgeMs: 0,
          workDirMaxBytes: 0,
        }),
      );

      expect(result.removedWorkDirs).toBe(0);
      expect(await fse.pathExists(workDir)).toBe(true);
    });

    it("skips a work directory whose walk crosses the entry cap", async () => {
      const { workDir } = await makeTaskFiles(TASK_A, { ageHours: 48 });

      const result = await pruneWorkspaces(
        baseOptions({
          commentTaskIds: [TASK_A],
          maxWalkEntries: 1,
        }),
      );

      expect(result.removedWorkDirs).toBe(0);
      expect(await fse.pathExists(workDir)).toBe(true);
    });
  });

  describe("listProcessWorkingDirs", () => {
    it("lists the cwd of the numeric processes and strips the deleted suffix", async () => {
      await fse.ensureDir(path.join(procRoot, "123"));
      await fse.symlink("/home/user/repo", path.join(procRoot, "123", "cwd"));
      await fse.ensureDir(path.join(procRoot, "456"));
      await fse.symlink(
        "/tmp/clone (deleted)",
        path.join(procRoot, "456", "cwd"),
      );
      await fse.ensureDir(path.join(procRoot, "789"));
      await fse.ensureDir(path.join(procRoot, "not-a-pid"));
      await fse.symlink("/opt/x", path.join(procRoot, "not-a-pid", "cwd"));

      const dirs = await listProcessWorkingDirs(procRoot);

      expect(dirs).not.toBeNull();
      expect(dirs).toHaveLength(2);
      expect(dirs).toEqual(
        expect.arrayContaining(["/home/user/repo", "/tmp/clone"]),
      );
    });

    it("returns null when the proc root is unreadable", async () => {
      const dirs = await listProcessWorkingDirs(
        path.join(root, "missing-proc"),
      );
      expect(dirs).toBeNull();
    });
  });
});
