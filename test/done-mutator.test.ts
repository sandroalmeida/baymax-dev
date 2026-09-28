import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mutatePostPushDone, runPostPushDoneBadgeMutation } from '../src/orchestrator/index.js';

const execFileAsync = promisify(execFile);

describe('Post-Push Done Badge Mutator (M3.4·3)', () => {
  let tempBaseDir: string;
  let localRepoDir: string;
  let remoteRepoDir: string;

  beforeEach(async () => {
    const rawTemp = await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-done-test-'));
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

    // 3. Initial commit and push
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

  it('halts with ENVIRONMENT_INTEGRITY_COMPROMISED when target is not a git repository', async () => {
    const nonGitDir = path.join(tempBaseDir, 'not-a-repo');
    await fs.mkdir(nonGitDir, { recursive: true });

    const result = await mutatePostPushDone({
      taskFilePath: 'docs/tasks/task-sample.html',
      workingDirectory: nonGitDir,
    });

    expect(result.success).toBe(false);
    expect(result.shouldHalt).toBe(true);
    expect(result.haltReason).toBe('ENVIRONMENT_INTEGRITY_COMPROMISED');
  });

  it('halts with MISSING_TASK_FILE when task document does not exist', async () => {
    const result = await mutatePostPushDone({
      taskFilePath: 'docs/tasks/nonexistent-task.html',
      workingDirectory: localRepoDir,
    });

    expect(result.success).toBe(false);
    expect(result.shouldHalt).toBe(true);
    expect(result.haltReason).toBe('MISSING_TASK_FILE');
    expect(result.message).toContain('Target task document not found');
  });

  it('atomically mutates task document, companion writeup, and catalog hub badges to Done / Shipped', async () => {
    // 1. Create task HTML document
    const taskDir = path.join(localRepoDir, 'docs', 'tasks', 'm3');
    await fs.mkdir(taskDir, { recursive: true });
    const taskFilePath = path.join(taskDir, 'task-sample.html');
    await fs.writeFile(
      taskFilePath,
      `<!doctype html>
<html>
<body>
  <h1>Sample Task Title</h1>
  <div class="meta-row">
    <span><b>ID</b> — #M3.4·3</span>
    <span><b>Status</b> <span class="badge badge--slate">QA</span></span>
    <span><b>Type</b> <span class="badge">chore</span></span>
  </div>
</body>
</html>`,
      'utf-8',
    );

    // 2. Create companion writeup
    const writeupDir = path.join(localRepoDir, 'docs', 'pr-writeups');
    await fs.mkdir(writeupDir, { recursive: true });
    const writeupFilePath = path.join(writeupDir, 'sample-pr-writeup.html');
    await fs.writeFile(
      writeupFilePath,
      `<!doctype html>
<html>
<body>
  <h1>Sample Writeup</h1>
  <div class="meta-row">
    <span><b>Status</b> <span class="badge badge--slate">Approved · QA</span></span>
  </div>
</body>
</html>`,
      'utf-8',
    );

    // 3. Create catalog hub index
    const catalogDir = path.join(localRepoDir, 'docs', 'tasks');
    const catalogFilePath = path.join(catalogDir, 'index.html');
    await fs.writeFile(
      catalogFilePath,
      `<!doctype html>
<html>
<body>
  <ul class="tasks">
    <li><a class="task" href="m3/task-sample.html"><span class="tid">M3.4·3</span><span class="ttitle">Sample Task Title</span><span class="badge badge--slate tstatus">QA</span></a></li>
  </ul>
</body>
</html>`,
      'utf-8',
    );

    // Initial commit of documentation files
    await execFileAsync('git', ['add', '.'], { cwd: localRepoDir });
    await execFileAsync('git', ['commit', '-m', 'docs: seed task files'], { cwd: localRepoDir });
    await execFileAsync('git', ['push', 'origin', 'main'], { cwd: localRepoDir });

    const onTaskCompleted = vi.fn();
    const mockMultiplexer = {
      broadcast: vi.fn().mockReturnValue(1),
    };

    // Execute post-push mutation
    const result = await mutatePostPushDone({
      taskFilePath: 'docs/tasks/m3/task-sample.html',
      writeupFilePath: 'docs/pr-writeups/sample-pr-writeup.html',
      catalogPath: 'docs/tasks/index.html',
      workingDirectory: localRepoDir,
      onTaskCompleted,
      multiplexer: mockMultiplexer,
    });

    expect(result.success).toBe(true);
    expect(result.shouldHalt).toBe(false);
    expect(result.taskId).toBe('#M3.4·3');
    expect(result.taskTitle).toBe('Sample Task Title');
    expect(result.commitSha).toBeDefined();
    expect(result.shortSha).toBe(result.commitSha?.slice(0, 7));
    expect(result.eventEmitted).toBe(true);
    expect(result.updatedFiles).toContain('docs/tasks/m3/task-sample.html');
    expect(result.updatedFiles).toContain('docs/pr-writeups/sample-pr-writeup.html');
    expect(result.updatedFiles).toContain('docs/tasks/index.html');

    // Verify task HTML file badge updated on disk
    const updatedTask = await fs.readFile(taskFilePath, 'utf-8');
    expect(updatedTask).toContain(
      '<span><b>Status</b> <span class="badge badge--good">Done</span></span>',
    );

    // Verify writeup status badge updated on disk
    const updatedWriteup = await fs.readFile(writeupFilePath, 'utf-8');
    expect(updatedWriteup).toContain(
      '<span><b>Status</b> <span class="badge badge--good">Shipped</span></span>',
    );

    // Verify catalog task row status badge updated on disk
    const updatedCatalog = await fs.readFile(catalogFilePath, 'utf-8');
    expect(updatedCatalog).toContain('<span class="badge badge--good tstatus">Done</span>');

    // Verify commit created on main and pushed to remote
    const { stdout: localHead } = await execFileAsync('git', ['rev-parse', 'HEAD'], {
      cwd: localRepoDir,
    });
    expect(localHead.trim()).toBe(result.commitSha);

    const { stdout: remoteHead } = await execFileAsync('git', ['rev-parse', 'main'], {
      cwd: remoteRepoDir,
    });
    expect(remoteHead.trim()).toBe(result.commitSha);

    // Verify commit message
    const { stdout: commitMsg } = await execFileAsync('git', ['log', '-1', '--format=%B'], {
      cwd: localRepoDir,
    });
    expect(commitMsg).toContain('docs(tasks): mark Sample Task Title as done');

    // Verify event callback received payload
    expect(onTaskCompleted).toHaveBeenCalledTimes(1);
    expect(onTaskCompleted).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: '#M3.4·3',
        taskTitle: 'Sample Task Title',
        taskFilePath: 'docs/tasks/m3/task-sample.html',
        commitSha: result.commitSha,
      }),
    );

    // Verify multiplexer broadcast
    expect(mockMultiplexer.broadcast).toHaveBeenCalledTimes(1);
    expect(mockMultiplexer.broadcast).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'task:completed',
      }),
    );
  });

  it('supports skipCommit option to mutate badges on disk without git commit', async () => {
    const taskDir = path.join(localRepoDir, 'docs', 'tasks');
    await fs.mkdir(taskDir, { recursive: true });
    const taskFilePath = path.join(taskDir, 'task-local.html');
    await fs.writeFile(
      taskFilePath,
      `<!doctype html>
<html>
<body>
  <h1>Local Task</h1>
  <div class="meta-row">
    <span><b>ID</b> — #M3.4·9</span>
    <span><b>Status</b> <span class="badge badge--slate">QA</span></span>
  </div>
</body>
</html>`,
      'utf-8',
    );

    const { stdout: headBefore } = await execFileAsync('git', ['rev-parse', 'HEAD'], {
      cwd: localRepoDir,
    });

    const result = await mutatePostPushDone({
      taskFilePath: 'docs/tasks/task-local.html',
      workingDirectory: localRepoDir,
      skipCommit: true,
    });

    expect(result.success).toBe(true);
    expect(result.commitSha).toBeUndefined();
    expect(result.updatedFiles).toContain('docs/tasks/task-local.html');

    // Check disk content was updated
    const content = await fs.readFile(taskFilePath, 'utf-8');
    expect(content).toContain(
      '<span><b>Status</b> <span class="badge badge--good">Done</span></span>',
    );

    // Verify git HEAD did not move
    const { stdout: headAfter } = await execFileAsync('git', ['rev-parse', 'HEAD'], {
      cwd: localRepoDir,
    });
    expect(headAfter.trim()).toBe(headBefore.trim());
  });

  it('keeps a foreign staged file out of the post-push Done commit', async () => {
    const taskDir = path.join(localRepoDir, 'docs', 'tasks');
    const writeupDir = path.join(localRepoDir, 'docs', 'pr-writeups');
    await fs.mkdir(taskDir, { recursive: true });
    await fs.mkdir(writeupDir, { recursive: true });
    await fs.writeFile(
      path.join(taskDir, 'task-sample.html'),
      '<h1>Sample Task</h1><div class="meta-row"><span><b>ID</b> — #M3.4·11</span><span><b>Status</b> <span class="badge">QA</span></span></div>',
    );
    await fs.writeFile(
      path.join(writeupDir, 'sample-pr-writeup.html'),
      '<div class="meta-row"><span><b>Status</b> <span class="badge">Approved · QA</span></span></div>',
    );
    await execFileAsync('git', ['add', 'docs'], { cwd: localRepoDir });
    await execFileAsync('git', ['commit', '-m', 'first task commit'], { cwd: localRepoDir });
    await execFileAsync('git', ['push', 'origin', 'main'], { cwd: localRepoDir });

    await fs.writeFile(path.join(localRepoDir, 'foreign.txt'), 'unrelated staged content\n');
    await execFileAsync('git', ['add', 'foreign.txt'], { cwd: localRepoDir });

    const result = await mutatePostPushDone({
      taskFilePath: 'docs/tasks/task-sample.html',
      workingDirectory: localRepoDir,
    });

    expect(result.success).toBe(true);
    const { stdout: committed } = await execFileAsync(
      'git',
      ['show', '--pretty=format:', '--name-only', 'HEAD'],
      { cwd: localRepoDir },
    );
    expect(committed.trim().split('\n').sort()).toEqual([
      'docs/pr-writeups/sample-pr-writeup.html',
      'docs/tasks/task-sample.html',
    ]);
    const { stdout: staged } = await execFileAsync('git', ['diff', '--cached', '--name-only'], {
      cwd: localRepoDir,
    });
    expect(staged.trim()).toBe('foreign.txt');
  });

  it('refuses a catalog symlinked outside the repository without committing its content', async () => {
    const taskDir = path.join(localRepoDir, 'docs', 'tasks');
    await fs.mkdir(taskDir, { recursive: true });
    const external = path.join(tempBaseDir, 'external-catalog.html');
    await fs.writeFile(
      external,
      '<a class="task" href="task-sample.html"><span class="tid">M3.4·12</span><span class="badge tstatus">Ready</span></a>',
    );
    await fs.symlink(external, path.join(taskDir, 'index.html'));
    await fs.writeFile(
      path.join(taskDir, 'task-sample.html'),
      '<h1>Sample Task</h1><div class="meta-row"><span><b>ID</b> — #M3.4·12</span><span><b>Status</b> <span class="badge">QA</span></span></div>',
    );
    await execFileAsync('git', ['add', 'docs'], { cwd: localRepoDir });
    await execFileAsync('git', ['commit', '-m', 'task with linked catalog'], { cwd: localRepoDir });
    const { stdout: headBefore } = await execFileAsync('git', ['rev-parse', 'HEAD'], {
      cwd: localRepoDir,
    });

    const result = await mutatePostPushDone({
      taskFilePath: 'docs/tasks/task-sample.html',
      workingDirectory: localRepoDir,
    });

    expect(result.success).toBe(false);
    expect(result.haltReason).toBe('ENVIRONMENT_INTEGRITY_COMPROMISED');
    expect(result.message).toContain('Done document containment failed');
    const { stdout: headAfter } = await execFileAsync('git', ['rev-parse', 'HEAD'], {
      cwd: localRepoDir,
    });
    expect(headAfter).toBe(headBefore);
    expect((await fs.lstat(path.join(taskDir, 'index.html'))).isSymbolicLink()).toBe(true);
    expect(await fs.readFile(path.join(taskDir, 'task-sample.html'), 'utf-8')).toContain('QA');
  });

  it('handles custom commit message', async () => {
    const taskDir = path.join(localRepoDir, 'docs', 'tasks');
    await fs.mkdir(taskDir, { recursive: true });
    const taskFilePath = path.join(taskDir, 'task-custom.html');
    await fs.writeFile(
      taskFilePath,
      `<!doctype html>
<html>
<body>
  <h1>Custom Commit Task</h1>
  <div class="meta-row">
    <span><b>ID</b> — #M3.4·10</span>
    <span><b>Status</b> <span class="badge badge--slate">QA</span></span>
  </div>
</body>
</html>`,
      'utf-8',
    );

    const result = await mutatePostPushDone({
      taskFilePath: 'docs/tasks/task-custom.html',
      workingDirectory: localRepoDir,
      commitMessage: 'docs(tasks): custom done commit message',
    });

    expect(result.success).toBe(true);

    const { stdout: commitMsg } = await execFileAsync('git', ['log', '-1', '--format=%B'], {
      cwd: localRepoDir,
    });
    expect(commitMsg).toContain('docs(tasks): custom done commit message');
  });

  describe('document mutation failures', () => {
    const qaTask = `<html><body><h1>Failing Task</h1><div class="meta-row"><span><b>ID</b> — #M6.2·6</span><span><b>Status</b> <span class="badge badge--slate">QA</span></span></div></body></html>`;

    async function seed() {
      const taskDir = path.join(localRepoDir, 'docs', 'tasks');
      const writeupDir = path.join(localRepoDir, 'docs', 'pr-writeups');
      await fs.mkdir(taskDir, { recursive: true });
      await fs.mkdir(writeupDir, { recursive: true });
      await fs.writeFile(path.join(taskDir, 'task-failing.html'), qaTask);
      const writeup = path.join(writeupDir, 'failing-pr-writeup.html');
      await fs.writeFile(
        writeup,
        '<div class="meta-row"><span><b>Status</b> <span class="badge">Approved · QA</span></span></div>',
      );
      const catalog = path.join(taskDir, 'index.html');
      await fs.writeFile(
        catalog,
        '<a class="task" href="task-failing.html"><span class="tid">M6.2·6</span><span class="badge tstatus">Ready</span></a>',
      );
      return { writeup, catalog };
    }

    it('halts when the companion writeup cannot be read', async () => {
      const { writeup } = await seed();
      await fs.chmod(writeup, 0o000);
      try {
        const result = await mutatePostPushDone({
          taskFilePath: 'docs/tasks/task-failing.html',
          workingDirectory: localRepoDir,
          skipCommit: true,
        });
        expect(result.success).toBe(false);
        expect(result.shouldHalt).toBe(true);
        expect(result.message).toContain('companion writeup');
        expect(result.error).toMatch(/EACCES|permission denied/i);
      } finally {
        await fs.chmod(writeup, 0o644);
      }
    });

    it('halts when the catalog cannot be read', async () => {
      const { catalog } = await seed();
      await fs.chmod(catalog, 0o000);
      try {
        const result = await mutatePostPushDone({
          taskFilePath: 'docs/tasks/task-failing.html',
          workingDirectory: localRepoDir,
          skipCommit: true,
        });
        expect(result.success).toBe(false);
        expect(result.shouldHalt).toBe(true);
        expect(result.message).toContain('catalog');
      } finally {
        await fs.chmod(catalog, 0o644);
      }
    });

    it('reports a missing writeup and a missing catalog row as warnings, not failures', async () => {
      const { writeup, catalog } = await seed();
      await fs.rm(writeup);
      await fs.writeFile(catalog, '<html>No rows</html>');
      const result = await mutatePostPushDone({
        taskFilePath: 'docs/tasks/task-failing.html',
        workingDirectory: localRepoDir,
        skipCommit: true,
      });
      expect(result.success).toBe(true);
      expect(result.warnings).toEqual([
        'No companion writeup at docs/pr-writeups/failing-pr-writeup.html',
        'Task #M6.2·6 has no row in docs/tasks/index.html',
      ]);
      expect(result.message).toContain('Warnings:');
    });
  });

  it('aliases runPostPushDoneBadgeMutation identically to mutatePostPushDone', () => {
    expect(runPostPushDoneBadgeMutation).toBe(mutatePostPushDone);
  });
});
