import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  assertMainBranch,
  assertWorkingTreeCleanliness,
  checkWorkingTreeCleanliness,
  getGitBranch,
  getWorkingTreeStatus,
  GitError,
  GitNotRepositoryError,
  GitSafetyError,
  inspectGitEnvironment,
  parsePorcelainStatus,
} from '../src/catalog/index.js';

const execFileAsync = promisify(execFile);

describe('Git Status Parsing & Safety Verification (M2.1·3)', () => {
  let tempDir: string;

  beforeEach(async () => {
    const rawTemp = await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-status-parsing-test-'));
    tempDir = await fs.realpath(rawTemp);
  });

  afterEach(async () => {
    try {
      await fs.rm(tempDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup error
    }
  });

  async function initGitRepo(dir: string, branch = 'main'): Promise<void> {
    await execFileAsync('git', ['init', '-b', branch], { cwd: dir });
    await execFileAsync('git', ['config', 'user.name', 'Baymax Status Tester'], { cwd: dir });
    await execFileAsync('git', ['config', 'user.email', 'status-tester@baymax.dev'], { cwd: dir });
  }

  describe('Comprehensive Porcelain Status Fixture Matrix', () => {
    it('parses empty and whitespace-only output as clean tree', () => {
      expect(parsePorcelainStatus('', '/dummy/root')).toEqual([]);
      expect(parsePorcelainStatus('\n\n  \n', '/dummy/root')).toEqual([]);
    });

    it('accurately parses standard index and worktree status codes', () => {
      const fixture = [
        'A  src/staged-added.ts',
        ' M src/unstaged-modified.ts',
        'M  src/staged-modified.ts',
        'MM src/both-modified.ts',
        ' D src/unstaged-deleted.ts',
        'D  src/staged-deleted.ts',
        'R  src/old.ts -> src/renamed.ts',
        'C  src/orig.ts -> src/copied.ts',
        '?? src/untracked.ts',
        '!! build/ignored.js',
      ].join('\n');

      const parsed = parsePorcelainStatus(fixture, tempDir);
      expect(parsed).toHaveLength(10);

      // Staged addition
      expect(parsed[0]).toMatchObject({
        path: 'src/staged-added.ts',
        indexStatus: 'A',
        workingTreeStatus: ' ',
        rawStatus: 'A ',
      });

      // Unstaged modification
      expect(parsed[1]).toMatchObject({
        path: 'src/unstaged-modified.ts',
        indexStatus: ' ',
        workingTreeStatus: 'M',
        rawStatus: ' M',
      });

      // Staged modification
      expect(parsed[2]).toMatchObject({
        path: 'src/staged-modified.ts',
        indexStatus: 'M',
        workingTreeStatus: ' ',
        rawStatus: 'M ',
      });

      // Both modified
      expect(parsed[3]).toMatchObject({
        path: 'src/both-modified.ts',
        indexStatus: 'M',
        workingTreeStatus: 'M',
        rawStatus: 'MM',
      });

      // Unstaged deletion
      expect(parsed[4]).toMatchObject({
        path: 'src/unstaged-deleted.ts',
        indexStatus: ' ',
        workingTreeStatus: 'D',
        rawStatus: ' D',
      });

      // Staged deletion
      expect(parsed[5]).toMatchObject({
        path: 'src/staged-deleted.ts',
        indexStatus: 'D',
        workingTreeStatus: ' ',
        rawStatus: 'D ',
      });

      // Renamed destination
      expect(parsed[6]).toMatchObject({
        path: 'src/renamed.ts',
        indexStatus: 'R',
        workingTreeStatus: ' ',
        rawStatus: 'R ',
      });

      // Copied destination
      expect(parsed[7]).toMatchObject({
        path: 'src/copied.ts',
        indexStatus: 'C',
        workingTreeStatus: ' ',
        rawStatus: 'C ',
      });

      // Untracked
      expect(parsed[8]).toMatchObject({
        path: 'src/untracked.ts',
        indexStatus: '?',
        workingTreeStatus: '?',
        rawStatus: '??',
      });

      // Ignored
      expect(parsed[9]).toMatchObject({
        path: 'build/ignored.js',
        indexStatus: '!',
        workingTreeStatus: '!',
        rawStatus: '!!',
      });
    });

    it('correctly parses filenames containing arrows when not in rename/copy status', () => {
      const fixture = [
        '?? my -> arrow -> file.txt',
        ' M another -> arrow.txt',
        'A  staged -> arrow.txt',
      ].join('\n');

      const parsed = parsePorcelainStatus(fixture, tempDir);
      expect(parsed).toHaveLength(3);
      expect(parsed[0].path).toBe('my -> arrow -> file.txt');
      expect(parsed[1].path).toBe('another -> arrow.txt');
      expect(parsed[2].path).toBe('staged -> arrow.txt');
    });

    it('unescapes C-style quoted paths with spaces and special characters', () => {
      const fixture = [
        '?? "path with spaces/file name.txt"',
        '?? "nested/\\"double-quoted\\".txt"',
        '?? "tab\\tseparated.txt"',
      ].join('\n');

      const parsed = parsePorcelainStatus(fixture, tempDir);
      expect(parsed).toHaveLength(3);
      expect(parsed[0].path).toBe('path with spaces/file name.txt');
      expect(parsed[1].path).toBe('nested/"double-quoted".txt');
      expect(parsed[2].path).toBe('tab\tseparated.txt');
    });
  });

  describe('Live Working-Tree State Differentiation', () => {
    it('differentiates clean working tree from modified and untracked changes', async () => {
      await initGitRepo(tempDir);
      const testFile = path.join(tempDir, 'sample.txt');
      await fs.writeFile(testFile, 'initial content\n', 'utf-8');
      await execFileAsync('git', ['add', '.'], { cwd: tempDir });
      await execFileAsync('git', ['commit', '-m', 'commit 1'], { cwd: tempDir });

      // Clean state check
      let status = await getWorkingTreeStatus(tempDir);
      expect(status.clean).toBe(true);
      expect(status.dirtyFiles).toEqual([]);

      // Modify existing file
      await fs.writeFile(testFile, 'modified content\n', 'utf-8');
      status = await getWorkingTreeStatus(tempDir);
      expect(status.clean).toBe(false);
      expect(status.dirtyFiles).toHaveLength(1);
      expect(status.dirtyFiles[0].path).toBe('sample.txt');
      expect(status.dirtyFiles[0].workingTreeStatus).toBe('M');

      // Stage the modification
      await execFileAsync('git', ['add', 'sample.txt'], { cwd: tempDir });
      status = await getWorkingTreeStatus(tempDir);
      expect(status.clean).toBe(false);
      expect(status.dirtyFiles[0].indexStatus).toBe('M');
      expect(status.dirtyFiles[0].workingTreeStatus).toBe(' ');

      // Add a second untracked file
      const extraFile = path.join(tempDir, 'extra.json');
      await fs.writeFile(extraFile, '{}', 'utf-8');
      status = await getWorkingTreeStatus(tempDir);
      expect(status.clean).toBe(false);
      expect(status.dirtyFiles).toHaveLength(2);
    });

    it('validates allowed patterns against real disk changes and isolates foreign files', async () => {
      await initGitRepo(tempDir);
      await fs.writeFile(path.join(tempDir, 'init.txt'), 'ready\n', 'utf-8');
      await execFileAsync('git', ['add', '.'], { cwd: tempDir });
      await execFileAsync('git', ['commit', '-m', 'initial'], { cwd: tempDir });

      // Create an expected task report and an unexpected config file
      const reportPath = path.join(tempDir, 'docs', 'tasks', 'task-sample.html');
      await fs.mkdir(path.dirname(reportPath), { recursive: true });
      await fs.writeFile(reportPath, '<p>report</p>\n', 'utf-8');

      const roguePath = path.join(tempDir, '.env.secret');
      await fs.writeFile(roguePath, 'KEY=VALUE\n', 'utf-8');

      const result = await checkWorkingTreeCleanliness({
        cwd: tempDir,
        allowedPatterns: ['docs/tasks/*.html'],
      });

      expect(result.clean).toBe(false);
      expect(result.allowedFiles).toHaveLength(1);
      expect(result.allowedFiles[0].path).toBe('docs/tasks/task-sample.html');
      expect(result.foreignFiles).toHaveLength(1);
      expect(result.foreignFiles[0].path).toBe('.env.secret');

      // assertWorkingTreeCleanliness throws GitSafetyError
      await expect(
        assertWorkingTreeCleanliness({
          cwd: tempDir,
          allowedPatterns: ['docs/tasks/*.html'],
        }),
      ).rejects.toThrowError(GitSafetyError);
    });
  });

  describe('Branch & Detached HEAD Verification', () => {
    it('verifies active main branch and extracts tracking remote', async () => {
      await initGitRepo(tempDir, 'main');
      await fs.writeFile(path.join(tempDir, 'file.txt'), 'hello\n', 'utf-8');
      await execFileAsync('git', ['add', '.'], { cwd: tempDir });
      await execFileAsync('git', ['commit', '-m', 'first'], { cwd: tempDir });

      const branch = await getGitBranch(tempDir);
      expect(branch).toBe('main');

      const info = await inspectGitEnvironment(tempDir);
      expect(info.isMain).toBe(true);
      expect(info.isDetached).toBe(false);

      const asserted = await assertMainBranch(tempDir);
      expect(asserted.isMain).toBe(true);
    });

    it('rejects non-main feature branch with descriptive GitSafetyError', async () => {
      await initGitRepo(tempDir, 'main');
      await fs.writeFile(path.join(tempDir, 'file.txt'), 'hello\n', 'utf-8');
      await execFileAsync('git', ['add', '.'], { cwd: tempDir });
      await execFileAsync('git', ['commit', '-m', 'first'], { cwd: tempDir });

      // Switch to feature branch
      await execFileAsync('git', ['checkout', '-b', 'feature/task-42'], { cwd: tempDir });

      const branch = await getGitBranch(tempDir);
      expect(branch).toBe('feature/task-42');

      const info = await inspectGitEnvironment(tempDir);
      expect(info.isMain).toBe(false);
      expect(info.currentBranch).toBe('feature/task-42');

      await expect(assertMainBranch(tempDir)).rejects.toThrow(
        /Active branch is "feature\/task-42"; Baymax execution is strictly restricted to the "main" branch\./,
      );
    });

    it('rejects detached HEAD with explicit GitSafetyError', async () => {
      await initGitRepo(tempDir, 'main');
      await fs.writeFile(path.join(tempDir, 'file.txt'), 'hello\n', 'utf-8');
      await execFileAsync('git', ['add', '.'], { cwd: tempDir });
      await execFileAsync('git', ['commit', '-m', 'commit 1'], { cwd: tempDir });

      // Detach HEAD
      await execFileAsync('git', ['checkout', '--detach', 'HEAD'], { cwd: tempDir });

      const info = await inspectGitEnvironment(tempDir);
      expect(info.isDetached).toBe(true);
      expect(info.isMain).toBe(false);

      await expect(assertMainBranch(tempDir)).rejects.toThrow(
        /Repository is in a detached HEAD state; Baymax execution is strictly restricted to the "main" branch\./,
      );
    });
  });

  describe('Structured Error Classes and Diagnostics', () => {
    it('throws GitNotRepositoryError with targetPath and GIT_NOT_REPOSITORY code', async () => {
      // tempDir is not initialized with git
      try {
        await assertMainBranch(tempDir);
        expect.unreachable('Should have thrown GitNotRepositoryError');
      } catch (err: unknown) {
        expect(err).toBeInstanceOf(GitError);
        expect(err).toBeInstanceOf(GitNotRepositoryError);
        const gitErr = err as GitNotRepositoryError;
        expect(gitErr.code).toBe('GIT_NOT_REPOSITORY');
        expect(gitErr.targetPath).toBe(tempDir);
        expect(gitErr.message).toContain('Directory is not a Git repository');
      }
    });

    it('throws GitSafetyError with GIT_SAFETY_VIOLATION code and listed foreign files', async () => {
      await initGitRepo(tempDir);
      await fs.writeFile(path.join(tempDir, 'root.txt'), 'init\n', 'utf-8');
      await execFileAsync('git', ['add', '.'], { cwd: tempDir });
      await execFileAsync('git', ['commit', '-m', 'init'], { cwd: tempDir });

      // Create unexpected file
      await fs.writeFile(path.join(tempDir, 'foreign.js'), 'console.log(1);\n', 'utf-8');

      try {
        await assertWorkingTreeCleanliness({ cwd: tempDir, allowedPatterns: [] });
        expect.unreachable('Should have thrown GitSafetyError');
      } catch (err: unknown) {
        expect(err).toBeInstanceOf(GitError);
        expect(err).toBeInstanceOf(GitSafetyError);
        const safetyErr = err as GitSafetyError;
        expect(safetyErr.code).toBe('GIT_SAFETY_VIOLATION');
        expect(safetyErr.message).toContain(
          'unexpected dirty/uncommitted file(s) outside task scope',
        );
        expect(safetyErr.message).toContain('foreign.js');
      }
    });
  });
});
