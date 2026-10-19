import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  changedFingerprintPaths,
  computeReviewFingerprint,
  computeReviewFingerprintDetail,
  parseChangedPaths,
} from '../src/catalog/index.js';

describe('Review fingerprint (#M9.2·1)', () => {
  let root: string;
  const task = 'docs/tasks/m1/m1.1-group/task-do-it.html';
  const writeup = 'docs/pr-writeups/do-it-pr-writeup.html';

  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const write = async (file: string, content: string) => {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), content);
  };
  const fingerprint = () =>
    computeReviewFingerprint(root, {
      taskFile: path.join(root, task),
      writeupFile: path.join(root, writeup),
    });

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-fingerprint-')));
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'Test');
    git('config', 'commit.gpgsign', 'false');
    await write('src/app.ts', 'export const a = 1;\n');
    await write(task, '<span class="badge">Ready</span>\n');
    await write('docs/tasks/index.html', '<a class="task">Ready</a>\n');
    await write('docs/tasks/m1/index.html', '<a class="task">Ready</a>\n');
    await write('docs/implementation-plan.html', '<input type="checkbox" />\n');
    git('add', '.');
    git('commit', '-q', '-m', 'base');
    // The change under review: an edit, its report's status and a new writeup.
    await write('src/app.ts', 'export const a = 2;\n');
    await write(task, '<span class="badge">QA</span>\n');
    await write(writeup, '<div class="review-note">Approved</div>\n');
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('is a SHA-256 that two reviews of an unchanged tree share', async () => {
    const first = await fingerprint();
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(await fingerprint()).toBe(first);
  });

  it('is the same whether or not anything is staged', async () => {
    const unstaged = await fingerprint();
    git('add', 'src/app.ts');
    expect(await fingerprint()).toBe(unstaged);
    await write('src/new.ts', 'export {};\n');
    const untracked = await fingerprint();
    git('add', '-A');
    expect(await fingerprint()).toBe(untracked);
  });

  it('changes with one byte of a source file, an untracked file, a deletion or a mode', async () => {
    const before = await fingerprint();
    await write('src/app.ts', 'export const a = 3;\n');
    const edited = await fingerprint();
    expect(edited).not.toBe(before);

    await write('src/extra.ts', 'export {};\n');
    const added = await fingerprint();
    expect(added).not.toBe(edited);

    await fs.rm(path.join(root, 'docs/implementation-plan.html'));
    const deleted = await fingerprint();
    expect(deleted).not.toBe(added);

    await fs.chmod(path.join(root, 'src/extra.ts'), 0o755);
    expect(await fingerprint()).not.toBe(deleted);
  });

  it('leaves out the report, its writeup, the catalog pages and the findings notes', async () => {
    const before = await fingerprint();
    await write(task, '<span class="badge">Done</span>\n');
    await write(writeup, '<div class="review-note review-note--resolved">Shipped</div>\n');
    await write('docs/tasks/index.html', '<a class="task">Done</a>\n');
    await write('docs/tasks/m1/index.html', '<a class="task">Done</a>\n');
    await write('docs/tasks/m1/notes.md', '- a finding\n');
    expect(await fingerprint()).toBe(before);
    // The plan, and any other doc the implementation changed, is part of the change.
    await write('docs/implementation-plan.html', '<input type="checkbox" checked />\n');
    expect(await fingerprint()).not.toBe(before);
  });

  it('covers only the change since HEAD: a committed change is not part of it', async () => {
    git('add', '-A');
    git('commit', '-q', '-m', 'ship');
    // Nothing differs from HEAD, so nothing is hashed: SHA-256 of no input.
    expect(await fingerprint()).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
  });

  it('leaves out a writeup whose folder does not exist yet', async () => {
    await fs.rm(path.join(root, 'docs/pr-writeups'), { recursive: true });
    const before = await fingerprint();
    await write(writeup, '<div>written after the fingerprint</div>\n');
    expect(await fingerprint()).toBe(before);
  });

  it('gives each path its digest, with the same fingerprint as before (M9.2·2)', async () => {
    const detail = await computeReviewFingerprintDetail(root, {
      taskFile: path.join(root, task),
      writeupFile: path.join(root, writeup),
    });
    expect(detail.fingerprint).toBe(await fingerprint());
    // The report and the writeup are left out; the source change is in.
    expect(Object.keys(detail.paths)).toEqual(['src/app.ts']);
    expect(detail.paths['src/app.ts']).toMatch(/^[0-9a-f]{64}$/);
    // The digest is of what the path adds after its name: its kind, length and bytes.
    const content = 'export const a = 2;\n';
    expect(detail.paths['src/app.ts']).toBe(
      createHash('sha256').update(`file\0${content.length}\0${content}`).digest('hex'),
    );
    // The fingerprint is the M9.2·1 recipe over the same bytes, unchanged by the digests.
    expect(detail.fingerprint).toBe(
      createHash('sha256').update(`src/app.ts\0file\0${content.length}\0${content}`).digest('hex'),
    );
  });

  it('names the paths whose digest differs or that one side lacks (M9.2·2)', () => {
    expect(
      changedFingerprintPaths(
        { 'a.ts': '1', 'b.ts': '2', 'gone.ts': '3' },
        { 'a.ts': '1', 'b.ts': 'x', 'new.ts': '4' },
      ),
    ).toEqual(['b.ts', 'gone.ts', 'new.ts']);
    expect(changedFingerprintPaths({ 'a.ts': '1' }, { 'a.ts': '1' })).toEqual([]);
    // Without the reviewed side's digests: every path of the current change.
    expect(changedFingerprintPaths(null, { 'z.ts': '1', 'a.ts': '2' })).toEqual(['a.ts', 'z.ts']);
  });

  it('names both sides of a rename', () => {
    expect(parseChangedPaths('R  new.ts\0old.ts\0?? added.ts\0 M src/app.ts\0')).toEqual([
      'new.ts',
      'old.ts',
      'added.ts',
      'src/app.ts',
    ]);
  });
});
