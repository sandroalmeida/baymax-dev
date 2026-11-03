import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  executeAtomicCommitAndPush,
  formatTaskCommitMessage,
  runAtomicCommitAndPush,
} from '../src/orchestrator/index.js';
import { pushBranch } from '../src/orchestrator/gitCommit.js';

const execFileAsync = promisify(execFile);

describe('Atomic Commit and Push Executor (M3.4·2)', () => {
  let tempBaseDir: string;
  let localRepoDir: string;
  let remoteRepoDir: string;

  beforeEach(async () => {
    const rawTemp = await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-commit-test-'));
    tempBaseDir = await fs.realpath(rawTemp);
    localRepoDir = path.join(tempBaseDir, 'local');
    remoteRepoDir = path.join(tempBaseDir, 'remote.git');

    await fs.mkdir(localRepoDir, { recursive: true });
    await fs.mkdir(remoteRepoDir, { recursive: true });

    // 1. Create bare remote repository
    await execFileAsync('git', ['init', '--bare', '-b', 'main'], { cwd: remoteRepoDir });

    // 2. Create local repository
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: localRepoDir });
    await execFileAsync('git', ['config', 'user.name', 'Baymax Committer'], { cwd: localRepoDir });
    await execFileAsync('git', ['config', 'user.email', 'committer@baymax.dev'], {
      cwd: localRepoDir,
    });
    await execFileAsync('git', ['remote', 'add', 'origin', remoteRepoDir], { cwd: localRepoDir });

    // 3. Initial commit and push to establish remote main
    const initFile = path.join(localRepoDir, 'README.md');
    await fs.writeFile(initFile, '# Test Repo\n');
    await execFileAsync('git', ['add', 'README.md'], { cwd: localRepoDir });
    await execFileAsync('git', ['commit', '-m', 'chore: initial commit'], { cwd: localRepoDir });
    await execFileAsync('git', ['push', '-u', 'origin', 'main'], { cwd: localRepoDir });
  });

  afterEach(async () => {
    try {
      await fs.rm(tempBaseDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup error
    }
  });

  describe('formatTaskCommitMessage', () => {
    it('formats default Window Tide commit message', () => {
      const msg = formatTaskCommitMessage({
        taskTitle: 'Fix database connection timeout',
      });
      expect(msg).toBe('task: Fix database connection timeout');
    });

    it('formats conventional commit prefix when convention is conventional', () => {
      const featMsg = formatTaskCommitMessage({
        taskTitle: 'New API routes',
        taskType: 'feature',
        convention: 'conventional',
      });
      expect(featMsg).toBe('feat: New API routes');

      const bugMsg = formatTaskCommitMessage({
        taskTitle: 'Corrupt lock file',
        taskType: 'bug',
        convention: 'conventional',
      });
      expect(bugMsg).toBe('fix: Corrupt lock file');

      const choreMsg = formatTaskCommitMessage({
        taskTitle: 'Update dependencies',
        taskType: 'chore',
        convention: 'conventional',
      });
      expect(choreMsg).toBe('chore: Update dependencies');
    });

    it('appends commit body and Task-ID trailers', () => {
      const msg = formatTaskCommitMessage({
        taskTitle: 'Atomic commit runner',
        taskId: '#M3.4·2',
        commitBody: 'Implements atomic commit execution directly on main.',
        trailers: {
          'Reviewed-by': 'Reviewer <rev@baymax.dev>',
        },
      });

      expect(msg).toContain('task: Atomic commit runner');
      expect(msg).toContain('\n\nImplements atomic commit execution directly on main.');
      expect(msg).toContain('Reviewed-by: Reviewer <rev@baymax.dev>');
      expect(msg).toContain('Task-ID: #M3.4·2');
    });

    it('respects explicit commitMessage override', () => {
      const msg = formatTaskCommitMessage({
        taskTitle: 'Ignored Title',
        commitMessage: 'custom: explicit commit message',
      });
      expect(msg).toBe('custom: explicit commit message');
    });
  });

  describe('executeAtomicCommitAndPush safety and validation', () => {
    it('halts with ENVIRONMENT_INTEGRITY_COMPROMISED when target is not a git repository', async () => {
      const nonGitDir = path.join(tempBaseDir, 'not-a-repo');
      await fs.mkdir(nonGitDir, { recursive: true });

      const result = await executeAtomicCommitAndPush({
        workingDirectory: nonGitDir,
      });

      expect(result.success).toBe(false);
      expect(result.shouldHalt).toBe(true);
      expect(result.haltReason).toBe('ENVIRONMENT_INTEGRITY_COMPROMISED');
      expect(result.message).toContain('Failed to determine Git repository root');
    });

    it('halts with BRANCH_MISMATCH when on a branch other than main', async () => {
      await execFileAsync('git', ['checkout', '-b', 'feat/unauthorized-branch'], {
        cwd: localRepoDir,
      });

      const result = await executeAtomicCommitAndPush({
        workingDirectory: localRepoDir,
        taskTitle: 'Test task',
      });

      expect(result.success).toBe(false);
      expect(result.shouldHalt).toBe(true);
      expect(result.haltReason).toBe('BRANCH_MISMATCH');
      expect(result.message).toContain('Active branch is "feat/unauthorized-branch"');
    });

    it('halts with BRANCH_MISMATCH when in detached HEAD state', async () => {
      // Detach HEAD to current commit
      await execFileAsync('git', ['checkout', '--detach', 'HEAD'], { cwd: localRepoDir });

      const result = await executeAtomicCommitAndPush({
        workingDirectory: localRepoDir,
        taskTitle: 'Test task',
      });

      expect(result.success).toBe(false);
      expect(result.shouldHalt).toBe(true);
      expect(result.haltReason).toBe('BRANCH_MISMATCH');
      expect(result.message).toContain('detached HEAD');
    });

    it('halts with NOTHING_TO_COMMIT when working tree and index are clean', async () => {
      const result = await executeAtomicCommitAndPush({
        workingDirectory: localRepoDir,
        taskTitle: 'Clean working tree',
      });

      expect(result.success).toBe(false);
      expect(result.shouldHalt).toBe(true);
      expect(result.haltReason).toBe('NOTHING_TO_COMMIT');
      expect(result.message).toBe('No staged changes detected to commit.');
      expect(result.stagedFiles).toEqual([]);
    });

    it('refuses an explicit empty file list instead of committing the whole tree', async () => {
      await fs.writeFile(path.join(localRepoDir, 'foreign.txt'), 'unrelated change\n');
      const { stdout: headBefore } = await execFileAsync('git', ['rev-parse', 'HEAD'], {
        cwd: localRepoDir,
      });

      const result = await executeAtomicCommitAndPush({
        workingDirectory: localRepoDir,
        taskTitle: 'Empty validated bundle',
        files: [],
      });

      expect(result.success).toBe(false);
      expect(result.shouldHalt).toBe(true);
      expect(result.haltReason).toBe('NOTHING_TO_COMMIT');
      const { stdout: headAfter } = await execFileAsync('git', ['rev-parse', 'HEAD'], {
        cwd: localRepoDir,
      });
      expect(headAfter).toBe(headBefore);
      const { stdout: status } = await execFileAsync('git', ['status', '--porcelain'], {
        cwd: localRepoDir,
      });
      expect(status).toContain('?? foreign.txt');
    });
  });

  describe('dry run execution', () => {
    it('simulates staging, commit formatting, and push without modifying git log or remote', async () => {
      const newFile = path.join(localRepoDir, 'docs', 'new-doc.md');
      await fs.mkdir(path.dirname(newFile), { recursive: true });
      await fs.writeFile(newFile, 'Simulated doc\n');

      const { stdout: beforeSha } = await execFileAsync('git', ['rev-parse', 'HEAD'], {
        cwd: localRepoDir,
      });

      const result = await executeAtomicCommitAndPush({
        workingDirectory: localRepoDir,
        dryRun: true,
        taskTitle: 'Simulate commit',
        taskId: '#M3.4·2',
      });

      expect(result.success).toBe(true);
      expect(result.shouldHalt).toBe(false);
      expect(result.commitSha).toBe('0000000000000000000000000000000000000000');
      expect(result.shortSha).toBe('0000000');
      expect(result.commitMessage).toContain('task: Simulate commit');
      expect(result.stagedFiles).toContain('docs/new-doc.md');

      const { stdout: afterSha } = await execFileAsync('git', ['rev-parse', 'HEAD'], {
        cwd: localRepoDir,
      });
      // Git HEAD was NOT moved
      expect(afterSha.trim()).toBe(beforeSha.trim());
    });
  });

  describe('atomic commit and remote push execution', () => {
    it('stages specified files, creates commit, and pushes to remote main', async () => {
      const file1 = path.join(localRepoDir, 'src', 'feature.ts');
      const file2 = path.join(localRepoDir, 'docs', 'feature.md');
      await fs.mkdir(path.dirname(file1), { recursive: true });
      await fs.mkdir(path.dirname(file2), { recursive: true });
      await fs.writeFile(file1, 'export const val = 42;\n');
      await fs.writeFile(file2, '# Feature doc\n');

      const result = await executeAtomicCommitAndPush({
        workingDirectory: localRepoDir,
        files: ['src/feature.ts', 'docs/feature.md'],
        taskTitle: 'Atomic feature delivery',
        taskId: '#M3.4·2',
        commitBody: 'Detailed description of the feature delivery.',
      });

      expect(result.success).toBe(true);
      expect(result.shouldHalt).toBe(false);
      expect(result.commitSha).toBeDefined();
      expect(result.commitSha?.length).toBe(40);
      expect(result.shortSha).toBe(result.commitSha?.slice(0, 7));
      expect(result.stagedFiles).toEqual(['docs/feature.md', 'src/feature.ts']);
      expect(result.pushedRemote).toBe('origin');
      expect(result.pushedBranch).toBe('main');

      // Verify local HEAD matches commitSha
      const { stdout: localHead } = await execFileAsync('git', ['rev-parse', 'HEAD'], {
        cwd: localRepoDir,
      });
      expect(localHead.trim()).toBe(result.commitSha);

      // Verify remote received the commit
      const { stdout: remoteHead } = await execFileAsync('git', ['rev-parse', 'main'], {
        cwd: remoteRepoDir,
      });
      expect(remoteHead.trim()).toBe(result.commitSha);

      // Verify commit log message format
      const { stdout: commitLog } = await execFileAsync('git', ['log', '-1', '--format=%B'], {
        cwd: localRepoDir,
      });
      expect(commitLog).toContain('task: Atomic feature delivery');
      expect(commitLog).toContain('Detailed description of the feature delivery.');
      expect(commitLog).toContain('Task-ID: #M3.4·2');
    });

    it('commits explicit renames and deletions while leaving foreign staged files out', async () => {
      for (const name of ['old.txt', 'gone.txt', 'plain.txt']) {
        await fs.writeFile(path.join(localRepoDir, name), `${name}\n`);
      }
      await execFileAsync('git', ['add', '.'], { cwd: localRepoDir });
      await execFileAsync('git', ['commit', '-m', 'tracked files'], { cwd: localRepoDir });
      await execFileAsync('git', ['mv', 'old.txt', 'new.txt'], { cwd: localRepoDir });
      await execFileAsync('git', ['rm', '-q', 'gone.txt'], { cwd: localRepoDir });
      await fs.rm(path.join(localRepoDir, 'plain.txt'));
      await fs.writeFile(path.join(localRepoDir, 'foreign.txt'), 'unrelated\n');
      await execFileAsync('git', ['add', 'foreign.txt'], { cwd: localRepoDir });

      const result = await executeAtomicCommitAndPush({
        workingDirectory: localRepoDir,
        taskTitle: 'Rename and delete',
        files: ['old.txt', 'new.txt', 'gone.txt', 'plain.txt'],
      });

      expect(result.success).toBe(true);
      const { stdout: committed } = await execFileAsync(
        'git',
        ['show', '--pretty=format:', '--name-status', '--no-renames', 'HEAD'],
        { cwd: localRepoDir },
      );
      expect(committed.trim().split('\n').sort()).toEqual(
        ['A\tnew.txt', 'D\tgone.txt', 'D\told.txt', 'D\tplain.txt'].sort(),
      );
      const { stdout: staged } = await execFileAsync('git', ['diff', '--cached', '--name-only'], {
        cwd: localRepoDir,
      });
      expect(staged.trim()).toBe('foreign.txt');
      const { stdout: remoteHead } = await execFileAsync('git', ['rev-parse', 'main'], {
        cwd: remoteRepoDir,
      });
      expect(remoteHead.trim()).toBe(result.commitSha);
    });

    it('stages all changes when files parameter is omitted', async () => {
      const file1 = path.join(localRepoDir, 'a.txt');
      const file2 = path.join(localRepoDir, 'b.txt');
      await fs.writeFile(file1, 'hello a\n');
      await fs.writeFile(file2, 'hello b\n');

      const result = await executeAtomicCommitAndPush({
        workingDirectory: localRepoDir,
        taskTitle: 'Stage all files',
      });

      expect(result.success).toBe(true);
      expect(result.stagedFiles).toEqual(['a.txt', 'b.txt']);
      expect(result.commitMessage).toBe('task: Stage all files');
    });

    it('supports custom author identity', async () => {
      const testFile = path.join(localRepoDir, 'custom-author.txt');
      await fs.writeFile(testFile, 'custom author\n');

      const result = await executeAtomicCommitAndPush({
        workingDirectory: localRepoDir,
        taskTitle: 'Custom author commit',
        author: {
          name: 'Jane Dev',
          email: 'jane@baymax.dev',
        },
      });

      expect(result.success).toBe(true);

      const { stdout: authorLog } = await execFileAsync(
        'git',
        ['log', '-1', '--format=%an <%ae>'],
        {
          cwd: localRepoDir,
        },
      );
      expect(authorLog.trim()).toBe('Jane Dev <jane@baymax.dev>');
    });

    it('supports skipPush option to create commit locally without pushing to remote', async () => {
      const testFile = path.join(localRepoDir, 'no-push.txt');
      await fs.writeFile(testFile, 'no push content\n');

      const { stdout: remoteHeadBefore } = await execFileAsync('git', ['rev-parse', 'main'], {
        cwd: remoteRepoDir,
      });

      const result = await executeAtomicCommitAndPush({
        workingDirectory: localRepoDir,
        taskTitle: 'Local commit only',
        skipPush: true,
      });

      expect(result.success).toBe(true);
      expect(result.message).toContain('push skipped as requested');

      const { stdout: remoteHeadAfter } = await execFileAsync('git', ['rev-parse', 'main'], {
        cwd: remoteRepoDir,
      });
      // Remote HEAD did not move
      expect(remoteHeadAfter.trim()).toBe(remoteHeadBefore.trim());
    });

    it('automatically extracts task metadata from taskFilePath when provided', async () => {
      const taskDocPath = path.join(localRepoDir, 'docs', 'task-sample.html');
      await fs.mkdir(path.dirname(taskDocPath), { recursive: true });
      await fs.writeFile(
        taskDocPath,
        `<!doctype html>
<html>
<body>
  <h1>Sample Task Header</h1>
  <div class="meta-row">
    <span><b>ID</b> — #M3.4·99</span>
    <span><b>Type</b> <span class="badge">feature</span></span>
  </div>
</body>
</html>`,
      );

      const result = await executeAtomicCommitAndPush({
        workingDirectory: localRepoDir,
        taskFilePath: 'docs/task-sample.html',
      });

      expect(result.success).toBe(true);
      expect(result.commitMessage).toContain('task: Sample Task Header');
      expect(result.commitMessage).toContain('Task-ID: #M3.4·99');
    });

    it('retries push on transient failures and halts with GIT_PUSH_FAILED if exhausted', async () => {
      const testFile = path.join(localRepoDir, 'retry-test.txt');
      await fs.writeFile(testFile, 'push retry test\n');

      // Point remote to a non-existent invalid path
      await execFileAsync('git', ['remote', 'set-url', 'origin', '/nonexistent/path.git'], {
        cwd: localRepoDir,
      });

      const result = await executeAtomicCommitAndPush({
        workingDirectory: localRepoDir,
        taskTitle: 'Retry push task',
        pushRetries: 2,
        pushRetryDelayMs: 10,
      });

      expect(result.success).toBe(false);
      expect(result.shouldHalt).toBe(true);
      expect(result.haltReason).toBe('GIT_PUSH_FAILED');
      expect(result.retriesAttempted).toBe(2);
      expect(result.message).toContain('after 2 attempts');
    });

    it('completes a push that takes longer than five seconds', async () => {
      const hook = path.join(remoteRepoDir, 'hooks', 'pre-receive');
      await fs.writeFile(hook, '#!/bin/sh\nsleep 6\n');
      await fs.chmod(hook, 0o755);
      await fs.writeFile(path.join(localRepoDir, 'slow.txt'), 'slow push\n');

      const result = await executeAtomicCommitAndPush({
        workingDirectory: localRepoDir,
        files: ['slow.txt'],
        taskTitle: 'Slow push task',
        pushRetries: 1,
      });

      expect(result.success).toBe(true);
      expect(result.retriesAttempted).toBe(1);
      const { stdout } = await execFileAsync('git', ['log', '-1', '--format=%s', 'main'], {
        cwd: remoteRepoDir,
      });
      expect(stdout.trim()).toBe('task: Slow push task');
    }, 30_000);

    it('completes a commit whose hook takes longer than five seconds', async () => {
      const hook = path.join(localRepoDir, '.git', 'hooks', 'pre-commit');
      await fs.writeFile(hook, '#!/bin/sh\nsleep 6\n');
      await fs.chmod(hook, 0o755);
      await fs.writeFile(path.join(localRepoDir, 'hooked.txt'), 'slow hook\n');

      const result = await executeAtomicCommitAndPush({
        workingDirectory: localRepoDir,
        files: ['hooked.txt'],
        taskTitle: 'Slow hook task',
        skipPush: true,
      });

      expect(result.success).toBe(true);
      expect(result.commitSha).toMatch(/^[0-9a-f]{40}$/);
    }, 30_000);

    it('bounds a push by the configured push timeout', async () => {
      const hook = path.join(remoteRepoDir, 'hooks', 'pre-receive');
      await fs.writeFile(hook, '#!/bin/sh\nsleep 3\n');
      await fs.chmod(hook, 0o755);
      await fs.writeFile(path.join(localRepoDir, 'bounded.txt'), 'bounded push\n');

      const result = await executeAtomicCommitAndPush({
        workingDirectory: localRepoDir,
        files: ['bounded.txt'],
        taskTitle: 'Bounded push task',
        pushRetries: 1,
        pushTimeoutMs: 500,
      });

      expect(result.success).toBe(false);
      expect(result.haltReason).toBe('GIT_PUSH_FAILED');
      expect(result.commitSha).toMatch(/^[0-9a-f]{40}$/);
    }, 30_000);

    it('stops at the first timed-out push and reports the timeout, not the hook output', async () => {
      const runs = path.join(tempBaseDir, 'push-runs');
      const hook = path.join(localRepoDir, '.git', 'hooks', 'pre-push');
      await fs.writeFile(
        hook,
        `#!/bin/sh\necho run >> "${runs}"\necho Ran 41 tests OK >&2\nsleep 3\n`,
      );
      await fs.chmod(hook, 0o755);
      await fs.writeFile(path.join(localRepoDir, 'slow-hook.txt'), 'slow hook\n');

      const result = await executeAtomicCommitAndPush({
        workingDirectory: localRepoDir,
        files: ['slow-hook.txt'],
        taskTitle: 'Slow pre-push hook',
        pushRetryDelayMs: 1,
        pushTimeoutMs: 1_000,
      });

      expect(result.haltReason).toBe('GIT_PUSH_FAILED');
      expect(result.retriesAttempted).toBe(1);
      expect(result.message).toContain('git push timed out after 1 second');
      expect(result.message).toContain("raise the project's push timeout");
      expect(result.message).not.toContain('Ran 41 tests');
      expect((await fs.readFile(runs, 'utf-8')).trim().split('\n')).toHaveLength(1);
    }, 30_000);

    it('still retries a push that fails for any other reason', async () => {
      const runs = path.join(tempBaseDir, 'push-runs');
      const hook = path.join(localRepoDir, '.git', 'hooks', 'pre-push');
      await fs.writeFile(hook, `#!/bin/sh\necho run >> "${runs}"\nexit 1\n`);
      await fs.chmod(hook, 0o755);

      const pushed = await pushBranch(localRepoDir, { retries: 2, retryDelayMs: 1 });

      expect(pushed).toMatchObject({ success: false, attempts: 2 });
      expect(pushed.timedOut).toBeUndefined();
      expect((await fs.readFile(runs, 'utf-8')).trim().split('\n')).toHaveLength(2);
    }, 30_000);

    it('reports a stopped push as aborted, not as a timeout', async () => {
      const hook = path.join(localRepoDir, '.git', 'hooks', 'pre-push');
      await fs.writeFile(hook, '#!/bin/sh\nsleep 3\n');
      await fs.chmod(hook, 0o755);
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 200);

      const pushed = await pushBranch(localRepoDir, { retryDelayMs: 1, signal: controller.signal });

      expect(pushed).toMatchObject({ success: false, error: 'aborted' });
      expect(pushed.timedOut).toBeUndefined();
    }, 30_000);

    it('reports a timed-out commit hook as a timeout and leaves the index unlocked', async () => {
      const hook = path.join(localRepoDir, '.git', 'hooks', 'pre-commit');
      await fs.writeFile(hook, '#!/bin/sh\necho partial output >&2\nsleep 3\n');
      await fs.chmod(hook, 0o755);
      await fs.writeFile(path.join(localRepoDir, 'slow-commit.txt'), 'slow commit\n');

      const result = await executeAtomicCommitAndPush({
        workingDirectory: localRepoDir,
        files: ['slow-commit.txt'],
        taskTitle: 'Slow commit hook',
        skipPush: true,
        commitTimeoutMs: 1_000,
      });

      expect(result.haltReason).toBe('GIT_COMMIT_FAILED');
      expect(result.message).toContain('git commit timed out after 1 second');
      expect(result.message).toContain("raise the project's commit timeout");
      expect(result.message).not.toContain('partial output');
      await expect(fs.access(path.join(localRepoDir, '.git', 'index.lock'))).rejects.toThrow();
    }, 30_000);

    describe('what a hook started', () => {
      const pidFile = () => path.join(tempBaseDir, 'hook-child.pid');
      const isRunning = (pid: number) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      const childPid = async () => Number((await fs.readFile(pidFile(), 'utf-8')).trim());
      const expectGone = async (pid: number) => {
        await expect.poll(() => isRunning(pid), { timeout: 5_000 }).toBe(false);
      };
      const writeHook = async (name: string, child: string) => {
        const hook = path.join(localRepoDir, '.git', 'hooks', name);
        await fs.writeFile(hook, `#!/bin/sh\n${child} &\necho $! > "${pidFile()}"\nwait\n`);
        await fs.chmod(hook, 0o755);
      };
      const hookStarted = async () => {
        await expect
          .poll(() => fs.readFile(pidFile(), 'utf-8').catch(() => ''), { timeout: 5_000 })
          .toMatch(/\d+/);
      };

      afterEach(async () => {
        const pid = await childPid().catch(() => NaN);
        if (Number.isInteger(pid) && isRunning(pid)) process.kill(pid, 'SIGKILL');
      });

      it('ends with a timed-out push', async () => {
        await writeHook('pre-push', 'sleep 30');
        const pushed = await pushBranch(localRepoDir, { timeoutMs: 1_000 });
        expect(pushed.timedOut).toBe(true);
        await expectGone(await childPid());
      }, 30_000);

      it('is SIGKILLed when it ignores SIGTERM', async () => {
        await writeHook('pre-push', "(trap '' TERM; exec sleep 30)");
        const pushed = await pushBranch(localRepoDir, { timeoutMs: 1_000 });
        expect(pushed.timedOut).toBe(true);
        await expectGone(await childPid());
      }, 30_000);

      it('ends with a stopped push', async () => {
        await writeHook('pre-push', 'sleep 30');
        const controller = new AbortController();
        const pushing = pushBranch(localRepoDir, {
          retryDelayMs: 1,
          signal: controller.signal,
        });
        await hookStarted();
        controller.abort();
        expect(await pushing).toMatchObject({ success: false, error: 'aborted' });
        await expectGone(await childPid());
      }, 30_000);

      it('ends with a timed-out commit', async () => {
        await writeHook('pre-commit', 'sleep 30');
        await fs.writeFile(path.join(localRepoDir, 'group.txt'), 'group\n');
        const result = await executeAtomicCommitAndPush({
          workingDirectory: localRepoDir,
          files: ['group.txt'],
          taskTitle: 'Commit hook group',
          skipPush: true,
          commitTimeoutMs: 1_000,
        });
        expect(result.haltReason).toBe('GIT_COMMIT_FAILED');
        await expectGone(await childPid());
      }, 30_000);

      it('is left alone when Git fails by itself', async () => {
        const hook = path.join(localRepoDir, '.git', 'hooks', 'pre-push');
        await fs.writeFile(
          hook,
          `#!/bin/sh\nsleep 30 >/dev/null 2>&1 &\necho $! > "${pidFile()}"\nexit 1\n`,
        );
        await fs.chmod(hook, 0o755);
        const pushed = await pushBranch(localRepoDir, { retries: 1 });
        expect(pushed.success).toBe(false);
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        expect(isRunning(await childPid())).toBe(true);
      }, 30_000);

      it('ends when the daemon exits mid-push, on the built daemon code', async () => {
        await writeHook('pre-push', 'sleep 30');
        const gitModule = pathToFileURL(
          path.join(process.cwd(), 'dist', 'src', 'catalog', 'git.js'),
        ).href;
        const script = `
          import(${JSON.stringify(gitModule)}).then(({ execGit }) => {
            void execGit(['push', 'origin', 'main'], {
              cwd: ${JSON.stringify(localRepoDir)},
              timeoutMs: 60000,
              ownProcessGroup: true,
            });
            setInterval(() => {
              if (require('node:fs').existsSync(${JSON.stringify(pidFile())})) process.exit(0);
            }, 50);
          });`;
        await execFileAsync(process.execPath, ['-e', script], { timeout: 20_000 });
        await expectGone(await childPid());
      }, 30_000);
    });

    it('survives a hook that prints more than the default exec buffer', async () => {
      const hook = path.join(localRepoDir, '.git', 'hooks', 'pre-push');
      await fs.writeFile(hook, '#!/bin/sh\nhead -c 2000000 /dev/zero | tr "\\0" x >&2\n');
      await fs.chmod(hook, 0o755);
      await fs.writeFile(path.join(localRepoDir, 'chatty.txt'), 'chatty hook\n');

      const result = await executeAtomicCommitAndPush({
        workingDirectory: localRepoDir,
        files: ['chatty.txt'],
        taskTitle: 'Chatty pre-push hook',
      });

      expect(result.success).toBe(true);
    }, 30_000);

    it('aliases runAtomicCommitAndPush identically to executeAtomicCommitAndPush', () => {
      expect(runAtomicCommitAndPush).toBe(executeAtomicCommitAndPush);
    });
  });
});
