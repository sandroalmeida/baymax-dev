import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_FORBIDDEN_PATTERNS,
  isForbiddenPath,
  resolveCompanionWriteupPath,
  runFinalizeVerification,
} from '../src/orchestrator/phases/finalize.js';

const execFileAsync = promisify(execFile);

describe('Finalize Phase Handler & Working-Tree Verifier (M3.4·1)', () => {
  let tempDir: string;

  beforeEach(async () => {
    const rawTemp = await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-finalize-test-'));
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

  describe('isForbiddenPath & DEFAULT_FORBIDDEN_PATTERNS', () => {
    it('detects sensitive secrets and private key files', () => {
      expect(DEFAULT_FORBIDDEN_PATTERNS.length).toBeGreaterThan(0);
      expect(isForbiddenPath('.env')).toBe(true);
      expect(isForbiddenPath('.env.local')).toBe(true);
      expect(isForbiddenPath('server/.env.production')).toBe(true);
      expect(isForbiddenPath('certs/cert.pem')).toBe(true);
      expect(isForbiddenPath('keys/server.key')).toBe(true);
      expect(isForbiddenPath('auth.secret')).toBe(true);
      expect(isForbiddenPath('config/credentials.json')).toBe(true);
      expect(isForbiddenPath('.ssh/id_rsa')).toBe(true);
      expect(isForbiddenPath('.ssh/id_ed25519')).toBe(true);
    });

    it('detects transient OS debris and binary artifacts', () => {
      expect(isForbiddenPath('.DS_Store')).toBe(true);
      expect(isForbiddenPath('src/.DS_Store')).toBe(true);
      expect(isForbiddenPath('Thumbs.db')).toBe(true);
      expect(isForbiddenPath('node_modules/package/index.js')).toBe(true);
      expect(isForbiddenPath('bin/tool.exe')).toBe(true);
      expect(isForbiddenPath('dist/output.bin')).toBe(true);
      expect(isForbiddenPath('releases/installer.dmg')).toBe(true);
      expect(isForbiddenPath('archives/bundle.tar.gz')).toBe(true);
    });

    it('allows standard source and documentation files', () => {
      expect(isForbiddenPath('src/server/index.ts')).toBe(false);
      expect(isForbiddenPath('docs/tasks/task-1.html')).toBe(false);
      expect(isForbiddenPath('docs/pr-writeups/task-1-pr-writeup.html')).toBe(false);
      expect(isForbiddenPath('package.json')).toBe(false);
      expect(isForbiddenPath('README.md')).toBe(false);
    });

    it('supports custom forbidden patterns', () => {
      const customPatterns = [/.*\.secret-ext$/i, 'forbidden-folder/'];
      expect(isForbiddenPath('file.secret-ext', customPatterns)).toBe(true);
      expect(isForbiddenPath('forbidden-folder/item.txt', customPatterns)).toBe(true);
      expect(isForbiddenPath('.env', customPatterns)).toBe(false);
    });
  });

  describe('resolveCompanionWriteupPath', () => {
    it('resolves writeup path for task reports', () => {
      const taskPath = 'docs/tasks/m3/m3.4/task-finalize-handler-working-tree-verifier.html';
      const resolved = resolveCompanionWriteupPath(taskPath);
      expect(resolved).toBe(
        path.join('docs', 'pr-writeups', 'finalize-handler-working-tree-verifier-pr-writeup.html'),
      );
    });

    it('resolves writeup path for feature reports', () => {
      const featurePath = 'docs/tasks/m3/m3.3/feature-halt-resolution-api-controls.html';
      const resolved = resolveCompanionWriteupPath(featurePath);
      expect(resolved).toBe(
        path.join('docs', 'pr-writeups', 'halt-resolution-api-controls-pr-writeup.html'),
      );
    });

    it('resolves writeup path for bug reports', () => {
      const bugPath = 'docs/tasks/m1/bug-harness-adapter-timeout.html';
      const resolved = resolveCompanionWriteupPath(bugPath);
      expect(resolved).toBe(
        path.join('docs', 'pr-writeups', 'harness-adapter-timeout-pr-writeup.html'),
      );
    });

    it('resolves with custom repoRoot', () => {
      const taskPath = 'docs/tasks/m1/task-example.html';
      const resolved = resolveCompanionWriteupPath(taskPath, '/my/repo');
      expect(resolved).toBe(
        path.resolve('/my/repo', 'docs', 'pr-writeups', 'example-pr-writeup.html'),
      );
    });
  });

  describe('runFinalizeVerification - Git Invariants & Verification', () => {
    it('returns GIT_STATUS_FAILED when working directory is not a git repository', async () => {
      const result = await runFinalizeVerification({
        taskFilePath: path.join(tempDir, 'task.html'),
        workingDirectory: tempDir,
      });

      expect(result.success).toBe(false);
      expect(result.shouldHalt).toBe(true);
      expect(result.haltReason).toBe('GIT_STATUS_FAILED');
      expect(result.message).toContain('Failed to inspect git status');
    });

    it('passes verification on a valid working tree with task and writeup present', async () => {
      await initGitRepo(tempDir);

      // Create initial commit
      await fs.writeFile(path.join(tempDir, 'README.md'), '# Initial', 'utf-8');
      await execFileAsync('git', ['add', 'README.md'], { cwd: tempDir });
      await execFileAsync('git', ['commit', '-m', 'chore: initial commit'], { cwd: tempDir });

      // Create task document and PR writeup
      const taskPath = path.join(tempDir, 'docs', 'tasks', 'task-sample.html');
      const writeupPath = path.join(tempDir, 'docs', 'pr-writeups', 'sample-pr-writeup.html');
      await fs.mkdir(path.dirname(taskPath), { recursive: true });
      await fs.mkdir(path.dirname(writeupPath), { recursive: true });
      await fs.writeFile(taskPath, '<h1>Task Sample</h1>', 'utf-8');
      await fs.writeFile(writeupPath, '<h1>PR Writeup</h1>', 'utf-8');

      // Create a modified code file
      const codePath = path.join(tempDir, 'src', 'index.ts');
      await fs.mkdir(path.dirname(codePath), { recursive: true });
      await fs.writeFile(codePath, 'export const x = 1;', 'utf-8');

      const result = await runFinalizeVerification({
        taskFilePath: 'docs/tasks/task-sample.html',
        writeupFilePath: 'docs/pr-writeups/sample-pr-writeup.html',
        workingDirectory: tempDir,
        repoRoot: tempDir,
      });

      expect(result.success).toBe(true);
      expect(result.shouldHalt).toBe(false);
      expect(result.modifiedFiles).toContain('docs/tasks/task-sample.html');
      expect(result.modifiedFiles).toContain('docs/pr-writeups/sample-pr-writeup.html');
      expect(result.modifiedFiles).toContain('src/index.ts');
      expect(result.forbiddenFiles).toHaveLength(0);
      expect(result.missingFiles).toHaveLength(0);
    });

    it('rejects verification if forbidden credentials or binary files are detected', async () => {
      await initGitRepo(tempDir);

      const taskPath = path.join(tempDir, 'docs', 'tasks', 'task-sample.html');
      const writeupPath = path.join(tempDir, 'docs', 'pr-writeups', 'sample-pr-writeup.html');
      await fs.mkdir(path.dirname(taskPath), { recursive: true });
      await fs.mkdir(path.dirname(writeupPath), { recursive: true });
      await fs.writeFile(taskPath, '<h1>Task</h1>', 'utf-8');
      await fs.writeFile(writeupPath, '<h1>Writeup</h1>', 'utf-8');

      // Create forbidden files
      await fs.writeFile(path.join(tempDir, '.env'), 'SECRET=123', 'utf-8');
      await fs.writeFile(path.join(tempDir, '.DS_Store'), 'junk', 'utf-8');

      const result = await runFinalizeVerification({
        taskFilePath: 'docs/tasks/task-sample.html',
        writeupFilePath: 'docs/pr-writeups/sample-pr-writeup.html',
        workingDirectory: tempDir,
        repoRoot: tempDir,
      });

      expect(result.success).toBe(false);
      expect(result.shouldHalt).toBe(true);
      expect(result.haltReason).toBe('FORBIDDEN_FILES_DETECTED');
      expect(result.forbiddenFiles).toContain('.env');
      expect(result.forbiddenFiles).toContain('.DS_Store');
      expect(result.message).toContain('Forbidden files detected');
    });

    it('rejects verification if task specification or companion writeup is missing', async () => {
      await initGitRepo(tempDir);

      // Create a code file
      await fs.writeFile(path.join(tempDir, 'file.txt'), 'hello', 'utf-8');

      const result = await runFinalizeVerification({
        taskFilePath: 'docs/tasks/non-existent-task.html',
        writeupFilePath: 'docs/pr-writeups/non-existent-writeup.html',
        workingDirectory: tempDir,
        repoRoot: tempDir,
      });

      expect(result.success).toBe(false);
      expect(result.shouldHalt).toBe(true);
      expect(result.haltReason).toBe('MISSING_TASK_SPEC');
      expect(result.missingFiles).toHaveLength(2);
      expect(result.missingFiles).toContain('docs/tasks/non-existent-task.html');
      expect(result.missingFiles).toContain('docs/pr-writeups/non-existent-writeup.html');
    });

    it('executes verification test command and succeeds when exit code is 0', async () => {
      await initGitRepo(tempDir);

      const taskPath = path.join(tempDir, 'docs', 'tasks', 'task-sample.html');
      const writeupPath = path.join(tempDir, 'docs', 'pr-writeups', 'sample-pr-writeup.html');
      await fs.mkdir(path.dirname(taskPath), { recursive: true });
      await fs.mkdir(path.dirname(writeupPath), { recursive: true });
      await fs.writeFile(taskPath, '<h1>Task</h1>', 'utf-8');
      await fs.writeFile(writeupPath, '<h1>Writeup</h1>', 'utf-8');

      const result = await runFinalizeVerification({
        taskFilePath: 'docs/tasks/task-sample.html',
        writeupFilePath: 'docs/pr-writeups/sample-pr-writeup.html',
        workingDirectory: tempDir,
        repoRoot: tempDir,
        verifyCommand: 'echo "All checks passed"',
      });

      expect(result.success).toBe(true);
      expect(result.shouldHalt).toBe(false);
      expect(result.testOutput).toBeDefined();
      expect(result.testOutput?.exitCode).toBe(0);
      expect(result.testOutput?.stdout).toContain('All checks passed');
    });

    it('fails verification and halts when verification test command exits non-zero', async () => {
      await initGitRepo(tempDir);

      const taskPath = path.join(tempDir, 'docs', 'tasks', 'task-sample.html');
      const writeupPath = path.join(tempDir, 'docs', 'pr-writeups', 'sample-pr-writeup.html');
      await fs.mkdir(path.dirname(taskPath), { recursive: true });
      await fs.mkdir(path.dirname(writeupPath), { recursive: true });
      await fs.writeFile(taskPath, '<h1>Task</h1>', 'utf-8');
      await fs.writeFile(writeupPath, '<h1>Writeup</h1>', 'utf-8');

      const result = await runFinalizeVerification({
        taskFilePath: 'docs/tasks/task-sample.html',
        writeupFilePath: 'docs/pr-writeups/sample-pr-writeup.html',
        workingDirectory: tempDir,
        repoRoot: tempDir,
        verifyCommand: 'sh -c "echo error occurred >&2; exit 2"',
      });

      expect(result.success).toBe(false);
      expect(result.shouldHalt).toBe(true);
      expect(result.haltReason).toBe('VERIFICATION_TEST_FAILED');
      expect(result.testOutput).toBeDefined();
      expect(result.testOutput?.exitCode).toBe(2);
      expect(result.testOutput?.stderr).toContain('error occurred');
      expect(result.message).toContain('failed with exit code 2');
    });

    it('skips verification test when skipVerifyTest is true', async () => {
      await initGitRepo(tempDir);

      const taskPath = path.join(tempDir, 'docs', 'tasks', 'task-sample.html');
      const writeupPath = path.join(tempDir, 'docs', 'pr-writeups', 'sample-pr-writeup.html');
      await fs.mkdir(path.dirname(taskPath), { recursive: true });
      await fs.mkdir(path.dirname(writeupPath), { recursive: true });
      await fs.writeFile(taskPath, '<h1>Task</h1>', 'utf-8');
      await fs.writeFile(writeupPath, '<h1>Writeup</h1>', 'utf-8');

      const result = await runFinalizeVerification({
        taskFilePath: 'docs/tasks/task-sample.html',
        writeupFilePath: 'docs/pr-writeups/sample-pr-writeup.html',
        workingDirectory: tempDir,
        repoRoot: tempDir,
        verifyCommand: 'exit 1',
        skipVerifyTest: true,
      });

      expect(result.success).toBe(true);
      expect(result.shouldHalt).toBe(false);
      expect(result.testOutput).toBeUndefined();
    });

    it('handles verification command timeouts gracefully', async () => {
      await initGitRepo(tempDir);

      const taskPath = path.join(tempDir, 'docs', 'tasks', 'task-sample.html');
      const writeupPath = path.join(tempDir, 'docs', 'pr-writeups', 'sample-pr-writeup.html');
      await fs.mkdir(path.dirname(taskPath), { recursive: true });
      await fs.mkdir(path.dirname(writeupPath), { recursive: true });
      await fs.writeFile(taskPath, '<h1>Task</h1>', 'utf-8');
      await fs.writeFile(writeupPath, '<h1>Writeup</h1>', 'utf-8');

      const result = await runFinalizeVerification({
        taskFilePath: 'docs/tasks/task-sample.html',
        writeupFilePath: 'docs/pr-writeups/sample-pr-writeup.html',
        workingDirectory: tempDir,
        repoRoot: tempDir,
        verifyCommand: 'sleep 5',
        verifyTimeoutMs: 150,
      });

      expect(result.success).toBe(false);
      expect(result.shouldHalt).toBe(true);
      expect(result.haltReason).toBe('VERIFICATION_TEST_FAILED');
      expect(result.testOutput?.exitCode).toBe(-1);
      expect(result.testOutput?.stderr).toContain('timed out');
    });

    it.each([
      ['a grandchild that keeps stdout open', 'sh -c "sleep 5; true"'],
      ['a grandchild that ignores SIGTERM', `sh -c "trap '' TERM; sleep 5; true"`],
    ])('terminates the whole process group on timeout for %s', async (_label, verifyCommand) => {
      await initGitRepo(tempDir);

      const taskPath = path.join(tempDir, 'docs', 'tasks', 'task-sample.html');
      const writeupPath = path.join(tempDir, 'docs', 'pr-writeups', 'sample-pr-writeup.html');
      await fs.mkdir(path.dirname(taskPath), { recursive: true });
      await fs.mkdir(path.dirname(writeupPath), { recursive: true });
      await fs.writeFile(taskPath, '<h1>Task</h1>', 'utf-8');
      await fs.writeFile(writeupPath, '<h1>Writeup</h1>', 'utf-8');

      const started = Date.now();
      const result = await runFinalizeVerification({
        taskFilePath: 'docs/tasks/task-sample.html',
        writeupFilePath: 'docs/pr-writeups/sample-pr-writeup.html',
        workingDirectory: tempDir,
        repoRoot: tempDir,
        verifyCommand,
        verifyTimeoutMs: 150,
      });

      expect(Date.now() - started).toBeLessThan(3000);
      expect(result.success).toBe(false);
      expect(result.haltReason).toBe('VERIFICATION_TEST_FAILED');
      expect(result.testOutput?.exitCode).toBe(-1);
    });
  });
});
