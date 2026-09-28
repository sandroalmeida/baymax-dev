import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  assertMainBranch,
  execGit,
  findGitRoot,
  getGitBranch,
  GitNotRepositoryError,
  GitSafetyError,
  inspectGitEnvironment,
} from '../src/catalog/index.js';

const execFileAsync = promisify(execFile);

describe('Git Inspector Branch Verification (M2.1·1)', () => {
  let tempDir: string;

  beforeEach(async () => {
    const rawTemp = await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-git-test-'));
    tempDir = await fs.realpath(rawTemp);
  });

  afterEach(async () => {
    try {
      await fs.rm(tempDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup error
    }
  });

  it('finds git root and current branch in active project', async () => {
    const root = await findGitRoot(process.cwd());
    expect(root).toBeDefined();
    expect(typeof root).toBe('string');
    expect(root.length).toBeGreaterThan(0);

    // Finding git root from a subfolder resolves to the same root
    const subDirRoot = await findGitRoot(path.join(root, 'src', 'catalog'));
    expect(subDirRoot).toBe(root);

    // Active branch in project should be 'main'
    const branch = await getGitBranch(process.cwd());
    expect(branch).toBe('main');

    // inspectGitEnvironment in project
    const info = await inspectGitEnvironment(process.cwd());
    expect(info.root).toBe(root);
    expect(info.currentBranch).toBe('main');
    expect(info.isMain).toBe(true);
    expect(info.isDetached).toBe(false);
    expect(info.trackingBranch).toBe('origin/main');
    expect(info.aheadCount).toBeGreaterThanOrEqual(0);
    expect(info.behindCount).toBeGreaterThanOrEqual(0);

    // assertMainBranch succeeds without throwing
    const asserted = await assertMainBranch(process.cwd());
    expect(asserted.isMain).toBe(true);
  });

  it('throws GitNotRepositoryError when executed outside of a git repository', async () => {
    // tempDir is an empty non-git directory
    await expect(findGitRoot(tempDir)).rejects.toThrow(GitNotRepositoryError);
    await expect(getGitBranch(tempDir)).rejects.toThrow(GitNotRepositoryError);
    await expect(inspectGitEnvironment(tempDir)).rejects.toThrow(GitNotRepositoryError);
    await expect(assertMainBranch(tempDir)).rejects.toThrow(GitNotRepositoryError);

    try {
      await findGitRoot(tempDir);
    } catch (err) {
      expect(err).toBeInstanceOf(GitNotRepositoryError);
      const gitErr = err as GitNotRepositoryError;
      expect(gitErr.code).toBe('GIT_NOT_REPOSITORY');
      expect(gitErr.targetPath).toBe(tempDir);
    }
  });

  it('accurately inspects temporary git repo on main and rejects feature branch', async () => {
    // 1. Initialize a new repo in tempDir with initial commit on main
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: tempDir });
    await execFileAsync('git', ['config', 'user.name', 'Baymax Test'], { cwd: tempDir });
    await execFileAsync('git', ['config', 'user.email', 'test@baymax.dev'], { cwd: tempDir });

    const dummyFile = path.join(tempDir, 'README.md');
    await fs.writeFile(dummyFile, '# Temp Repo\n');
    await execFileAsync('git', ['add', '.'], { cwd: tempDir });
    await execFileAsync('git', ['commit', '-m', 'initial commit'], { cwd: tempDir });

    // 2. Validate on main without upstream
    const initialInfo = await inspectGitEnvironment(tempDir);
    expect(initialInfo.root).toBe(tempDir);
    expect(initialInfo.currentBranch).toBe('main');
    expect(initialInfo.isMain).toBe(true);
    expect(initialInfo.isDetached).toBe(false);
    expect(initialInfo.trackingBranch).toBeNull();
    expect(initialInfo.aheadCount).toBe(0);
    expect(initialInfo.behindCount).toBe(0);

    await expect(assertMainBranch(tempDir)).resolves.toEqual(initialInfo);

    // 3. Switch to a feature branch
    await execFileAsync('git', ['checkout', '-b', 'feat/test-experimental'], { cwd: tempDir });

    const featureInfo = await inspectGitEnvironment(tempDir);
    expect(featureInfo.currentBranch).toBe('feat/test-experimental');
    expect(featureInfo.isMain).toBe(false);
    expect(featureInfo.isDetached).toBe(false);

    // assertMainBranch must throw GitSafetyError
    await expect(assertMainBranch(tempDir)).rejects.toThrow(GitSafetyError);
    await expect(assertMainBranch(tempDir)).rejects.toThrow(
      'Active branch is "feat/test-experimental"; Baymax execution is strictly restricted to the "main" branch.',
    );
  });

  it('rejects detached HEAD state with explicit GitSafetyError', async () => {
    // Initialize repo with two commits so we can detach HEAD
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: tempDir });
    await execFileAsync('git', ['config', 'user.name', 'Baymax Test'], { cwd: tempDir });
    await execFileAsync('git', ['config', 'user.email', 'test@baymax.dev'], { cwd: tempDir });

    const file1 = path.join(tempDir, 'file1.txt');
    await fs.writeFile(file1, 'commit 1\n');
    await execFileAsync('git', ['add', '.'], { cwd: tempDir });
    await execFileAsync('git', ['commit', '-m', 'commit 1'], { cwd: tempDir });

    const file2 = path.join(tempDir, 'file2.txt');
    await fs.writeFile(file2, 'commit 2\n');
    await execFileAsync('git', ['add', '.'], { cwd: tempDir });
    await execFileAsync('git', ['commit', '-m', 'commit 2'], { cwd: tempDir });

    // Detach HEAD to previous commit
    await execFileAsync('git', ['checkout', '--detach', 'HEAD~1'], { cwd: tempDir });

    const info = await inspectGitEnvironment(tempDir);
    expect(info.isDetached).toBe(true);
    expect(info.currentBranch).toBe('HEAD');
    expect(info.isMain).toBe(false);

    // assertMainBranch must throw GitSafetyError
    await expect(assertMainBranch(tempDir)).rejects.toThrow(GitSafetyError);
    await expect(assertMainBranch(tempDir)).rejects.toThrow('detached HEAD state');
  });

  it('parses tracking remote and ahead/behind counts when upstream is configured', async () => {
    // Create an upstream bare repo and a clone
    const remoteDir = path.join(tempDir, 'remote.git');
    const localDir = path.join(tempDir, 'local');

    await fs.mkdir(remoteDir);
    await fs.mkdir(localDir);

    await execFileAsync('git', ['init', '--bare', '-b', 'main'], { cwd: remoteDir });

    // Init local repo and push to remote
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: localDir });
    await execFileAsync('git', ['config', 'user.name', 'Baymax Test'], { cwd: localDir });
    await execFileAsync('git', ['config', 'user.email', 'test@baymax.dev'], { cwd: localDir });
    await execFileAsync('git', ['remote', 'add', 'origin', remoteDir], { cwd: localDir });

    const file = path.join(localDir, 'file.txt');
    await fs.writeFile(file, 'initial\n');
    await execFileAsync('git', ['add', '.'], { cwd: localDir });
    await execFileAsync('git', ['commit', '-m', 'initial commit'], { cwd: localDir });
    await execFileAsync('git', ['push', '-u', 'origin', 'main'], { cwd: localDir });

    // Initially in sync
    let info = await inspectGitEnvironment(localDir);
    expect(info.trackingBranch).toBe('origin/main');
    expect(info.aheadCount).toBe(0);
    expect(info.behindCount).toBe(0);

    // Add local commit (ahead by 1)
    await fs.writeFile(file, 'initial + local edit\n');
    await execFileAsync('git', ['add', '.'], { cwd: localDir });
    await execFileAsync('git', ['commit', '-m', 'local commit ahead'], { cwd: localDir });

    info = await inspectGitEnvironment(localDir);
    expect(info.trackingBranch).toBe('origin/main');
    expect(info.aheadCount).toBe(1);
    expect(info.behindCount).toBe(0);
  });

  it('execGit helper executes git commands with timeout protection', async () => {
    const { stdout } = await execGit(['version'], { cwd: tempDir });
    expect(stdout).toContain('git version');
  });

  it('execGit and findGitRoot refuse to fall back to the daemon working directory', async () => {
    const missing = undefined as unknown as { cwd: string };
    await expect(execGit(['version'], missing)).rejects.toThrow('requires an explicit cwd');
    await expect(execGit(['version'], { cwd: '' })).rejects.toThrow('requires an explicit cwd');
    await expect(findGitRoot(undefined as unknown as string)).rejects.toThrow(
      'requires an explicit cwd',
    );
  });
});
