import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  assertWorkingTreeCleanliness,
  checkWorkingTreeCleanliness,
  getWorkingTreeStatus,
  GitNotRepositoryError,
  GitSafetyError,
  isPathAllowed,
  matchPathPattern,
  parsePorcelainStatus,
} from '../src/catalog/index.js';

const execFileAsync = promisify(execFile);

describe('Working-tree Cleanliness Validator (M2.1·2)', () => {
  let tempDir: string;

  beforeEach(async () => {
    const rawTemp = await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-cleanliness-test-'));
    tempDir = await fs.realpath(rawTemp);
  });

  afterEach(async () => {
    try {
      await fs.rm(tempDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup error
    }
  });

  async function initGitRepo(dir: string): Promise<void> {
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: dir });
    await execFileAsync('git', ['config', 'user.name', 'Baymax Test'], { cwd: dir });
    await execFileAsync('git', ['config', 'user.email', 'test@baymax.dev'], { cwd: dir });
  }

  describe('matchPathPattern & isPathAllowed', () => {
    it('matches exact relative paths', () => {
      expect(matchPathPattern('docs/tasks/task-1.html', 'docs/tasks/task-1.html')).toBe(true);
      expect(matchPathPattern('docs/tasks/task-1.html', 'docs/tasks/task-2.html')).toBe(false);
      expect(matchPathPattern('/docs/tasks/task-1.html', 'docs/tasks/task-1.html')).toBe(true);
    });

    it('matches wildcard and globstar patterns', () => {
      expect(matchPathPattern('docs/tasks/task-1.html', 'docs/tasks/*.html')).toBe(true);
      expect(matchPathPattern('docs/tasks/sub/task-1.html', 'docs/tasks/*.html')).toBe(false);
      expect(matchPathPattern('docs/tasks/sub/task-1.html', 'docs/**')).toBe(true);
      expect(matchPathPattern('src/catalog/git.ts', 'src/**/*.ts')).toBe(true);
      expect(matchPathPattern('README.md', '*.md')).toBe(true);
      expect(matchPathPattern('file.txt', 'file.*')).toBe(true);
      expect(matchPathPattern('file.json', 'file.*')).toBe(true);
      expect(matchPathPattern('other.txt', 'file.*')).toBe(false);
    });

    it('matches regular expressions', () => {
      expect(matchPathPattern('docs/tasks/task-foo.html', /^docs\/tasks\/task-[a-z]+\.html$/)).toBe(
        true,
      );
      expect(matchPathPattern('src/foo.ts', /^docs\//)).toBe(false);
    });

    it('evaluates isPathAllowed against a list of patterns', () => {
      const allowed = ['docs/tasks/index.html', /^docs\/pr-writeups\//, 'src/catalog/*.ts'];
      expect(isPathAllowed('docs/tasks/index.html', allowed)).toBe(true);
      expect(isPathAllowed('docs/pr-writeups/test-pr.html', allowed)).toBe(true);
      expect(isPathAllowed('src/catalog/git.ts', allowed)).toBe(true);
      expect(isPathAllowed('src/server/index.ts', allowed)).toBe(false);
    });
  });

  describe('parsePorcelainStatus', () => {
    it('parses various git porcelain status lines', () => {
      const output = [
        ' M src/index.ts',
        'M  src/app.ts',
        'A  src/new-feature.ts',
        ' D src/deleted.ts',
        '?? test/untracked.ts',
        'R  old-name.ts -> new-name.ts',
        '?? "path with spaces/file.txt"',
        '?? my -> file.txt',
        '?? "path/with\\"quotes.txt"',
      ].join('\n');

      const parsed = parsePorcelainStatus(output, '/test-repo');
      expect(parsed).toHaveLength(9);

      expect(parsed[0]).toEqual({
        path: 'src/index.ts',
        absolutePath: path.resolve('/test-repo', 'src/index.ts'),
        indexStatus: ' ',
        workingTreeStatus: 'M',
        rawStatus: ' M',
      });

      expect(parsed[1]).toEqual({
        path: 'src/app.ts',
        absolutePath: path.resolve('/test-repo', 'src/app.ts'),
        indexStatus: 'M',
        workingTreeStatus: ' ',
        rawStatus: 'M ',
      });

      expect(parsed[2]).toEqual({
        path: 'src/new-feature.ts',
        absolutePath: path.resolve('/test-repo', 'src/new-feature.ts'),
        indexStatus: 'A',
        workingTreeStatus: ' ',
        rawStatus: 'A ',
      });

      expect(parsed[3]).toEqual({
        path: 'src/deleted.ts',
        absolutePath: path.resolve('/test-repo', 'src/deleted.ts'),
        indexStatus: ' ',
        workingTreeStatus: 'D',
        rawStatus: ' D',
      });

      expect(parsed[4]).toEqual({
        path: 'test/untracked.ts',
        absolutePath: path.resolve('/test-repo', 'test/untracked.ts'),
        indexStatus: '?',
        workingTreeStatus: '?',
        rawStatus: '??',
      });

      expect(parsed[5]).toEqual({
        path: 'new-name.ts',
        absolutePath: path.resolve('/test-repo', 'new-name.ts'),
        indexStatus: 'R',
        workingTreeStatus: ' ',
        rawStatus: 'R ',
      });

      expect(parsed[6]).toEqual({
        path: 'path with spaces/file.txt',
        absolutePath: path.resolve('/test-repo', 'path with spaces/file.txt'),
        indexStatus: '?',
        workingTreeStatus: '?',
        rawStatus: '??',
      });

      expect(parsed[7]).toEqual({
        path: 'my -> file.txt',
        absolutePath: path.resolve('/test-repo', 'my -> file.txt'),
        indexStatus: '?',
        workingTreeStatus: '?',
        rawStatus: '??',
      });

      expect(parsed[8]).toEqual({
        path: 'path/with"quotes.txt',
        absolutePath: path.resolve('/test-repo', 'path/with"quotes.txt'),
        indexStatus: '?',
        workingTreeStatus: '?',
        rawStatus: '??',
      });
    });
  });

  describe('getWorkingTreeStatus & Cleanliness Evaluation', () => {
    it('returns clean status on pristine initialized repository', async () => {
      await initGitRepo(tempDir);
      await fs.writeFile(path.join(tempDir, 'initial.txt'), 'hello world\n', 'utf-8');
      await execFileAsync('git', ['add', '.'], { cwd: tempDir });
      await execFileAsync('git', ['commit', '-m', 'initial commit'], { cwd: tempDir });

      const status = await getWorkingTreeStatus(tempDir);
      expect(status.clean).toBe(true);
      expect(status.dirtyFiles).toEqual([]);

      const cleanliness = await checkWorkingTreeCleanliness({ cwd: tempDir });
      expect(cleanliness.clean).toBe(true);
      expect(cleanliness.dirtyFiles).toHaveLength(0);
      expect(cleanliness.allowedFiles).toHaveLength(0);
      expect(cleanliness.foreignFiles).toHaveLength(0);

      // assertWorkingTreeCleanliness resolves cleanly
      const asserted = await assertWorkingTreeCleanliness({ cwd: tempDir });
      expect(asserted.clean).toBe(true);
    });

    it('identifies unstaged and untracked changes', async () => {
      await initGitRepo(tempDir);
      await fs.writeFile(path.join(tempDir, 'file1.txt'), 'v1\n', 'utf-8');
      await execFileAsync('git', ['add', '.'], { cwd: tempDir });
      await execFileAsync('git', ['commit', '-m', 'commit 1'], { cwd: tempDir });

      // Modify existing file and create new untracked file
      await fs.writeFile(path.join(tempDir, 'file1.txt'), 'v2\n', 'utf-8');
      await fs.writeFile(path.join(tempDir, 'file2.txt'), 'new\n', 'utf-8');

      const status = await getWorkingTreeStatus(tempDir);
      expect(status.clean).toBe(false);
      expect(status.dirtyFiles).toHaveLength(2);

      const paths = status.dirtyFiles.map((f) => f.path);
      expect(paths).toContain('file1.txt');
      expect(paths).toContain('file2.txt');
    });

    it('permits dirty files that match allowed patterns and segregates foreign files', async () => {
      await initGitRepo(tempDir);
      await fs.writeFile(path.join(tempDir, 'committed.txt'), 'initial\n', 'utf-8');
      await execFileAsync('git', ['add', '.'], { cwd: tempDir });
      await execFileAsync('git', ['commit', '-m', 'initial'], { cwd: tempDir });

      // Create an allowed dirty file and an unexpected foreign file
      const subDir = path.join(tempDir, 'docs', 'tasks');
      await fs.mkdir(subDir, { recursive: true });
      await fs.writeFile(path.join(subDir, 'task-active.html'), '<html>task</html>\n', 'utf-8');
      await fs.writeFile(path.join(tempDir, 'rogue-script.sh'), '#!/bin/bash\n', 'utf-8');

      // 1. Only allow docs/**
      const partialResult = await checkWorkingTreeCleanliness({
        cwd: tempDir,
        allowedPatterns: ['docs/**'],
      });

      expect(partialResult.clean).toBe(false);
      expect(partialResult.dirtyFiles).toHaveLength(2);
      expect(partialResult.allowedFiles).toHaveLength(1);
      expect(partialResult.allowedFiles[0].path).toBe('docs/tasks/task-active.html');
      expect(partialResult.foreignFiles).toHaveLength(1);
      expect(partialResult.foreignFiles[0].path).toBe('rogue-script.sh');

      // assertWorkingTreeCleanliness throws GitSafetyError due to rogue-script.sh
      await expect(
        assertWorkingTreeCleanliness({
          cwd: tempDir,
          allowedPatterns: ['docs/**'],
        }),
      ).rejects.toThrowError(GitSafetyError);

      await expect(
        assertWorkingTreeCleanliness({
          cwd: tempDir,
          allowedPatterns: ['docs/**'],
        }),
      ).rejects.toThrow(/unexpected dirty\/uncommitted file\(s\) outside task scope/);

      // 2. Allow both patterns -> clean should be true
      const fullResult = await checkWorkingTreeCleanliness({
        cwd: tempDir,
        allowedPatterns: ['docs/**', 'rogue-script.sh'],
      });

      expect(fullResult.clean).toBe(true);
      expect(fullResult.allowedFiles).toHaveLength(2);
      expect(fullResult.foreignFiles).toHaveLength(0);

      const asserted = await assertWorkingTreeCleanliness({
        cwd: tempDir,
        allowedPatterns: ['docs/**', 'rogue-script.sh'],
      });
      expect(asserted.clean).toBe(true);
    });

    it('accurately normalizes paths when invoked from a nested subdirectory', async () => {
      await initGitRepo(tempDir);
      const deepDir = path.join(tempDir, 'packages', 'core', 'src');
      await fs.mkdir(deepDir, { recursive: true });
      await fs.writeFile(path.join(deepDir, 'index.ts'), 'export const a = 1;\n', 'utf-8');
      await execFileAsync('git', ['add', '.'], { cwd: tempDir });
      await execFileAsync('git', ['commit', '-m', 'init nested'], { cwd: tempDir });

      // Modify the nested file and create a root file
      await fs.writeFile(path.join(deepDir, 'index.ts'), 'export const a = 2;\n', 'utf-8');
      await fs.writeFile(path.join(tempDir, 'root-note.txt'), 'note\n', 'utf-8');

      // Call getWorkingTreeStatus from inside deepDir
      const statusFromDeep = await getWorkingTreeStatus(deepDir);
      expect(statusFromDeep.clean).toBe(false);

      const paths = statusFromDeep.dirtyFiles.map((f) => f.path);
      expect(paths).toContain('packages/core/src/index.ts');
      expect(paths).toContain('root-note.txt');

      // Absolute paths should resolve accurately to disk
      for (const item of statusFromDeep.dirtyFiles) {
        expect(path.isAbsolute(item.absolutePath)).toBe(true);
        expect(item.absolutePath.startsWith(tempDir)).toBe(true);
      }
    });

    it('throws GitNotRepositoryError when called outside any git repository', async () => {
      // tempDir has not been initialized with git
      await expect(getWorkingTreeStatus(tempDir)).rejects.toThrowError(GitNotRepositoryError);
      await expect(checkWorkingTreeCleanliness({ cwd: tempDir })).rejects.toThrowError(
        GitNotRepositoryError,
      );
      await expect(assertWorkingTreeCleanliness({ cwd: tempDir })).rejects.toThrowError(
        GitNotRepositoryError,
      );
    });
  });
});
