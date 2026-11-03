import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { updateCatalogRowForReport, refreshLastUpdated } from '../src/catalog/catalogRows.js';
import { mutatePostPushDone } from '../src/orchestrator/index.js';

const execFileAsync = promisify(execFile);

const REPORT_HREF = 'm11.1-timeline/task-define-contract.html';

const report = (status: string) =>
  `<html><body><div class="meta-row"><span><b>ID</b> — <code>M11.1&middot;1</code></span>` +
  `<span><b>Status</b> <span class="badge badge--slate">${status}</span></span></div>` +
  `<h1>Define the contract</h1></body></html>`;

const row = (href: string, tid: string, status: string) =>
  `<li><a class="task" href="${href}"><span class="tid">${tid}</span><span>Define the contract</span>` +
  `<span class="ttype">spike</span><span class="badge badge--good tstatus">${status}</span></a></li>`;

const milestonePage = (status: string) =>
  `<html><body><div class="meta-row"><span><b>Reports</b> — 2 · 0 Done · 2 active</span>` +
  `<span><b>Last updated</b> — 2026-10-13</span></div>\n` +
  `<!-- template: ${row(REPORT_HREF, 'M11.1·N', 'Open')} -->\n` +
  `<ul class="tasks">${row(REPORT_HREF, 'M11.1&middot;1', status)}` +
  `${row('m11.1-timeline/feature-other.html', 'M11.1&middot;2', 'Ready')}</ul></body></html>`;

// A table catalog keeps the badge in its own cell, beside the link.
const tableRow = (href: string, tid: string, status: string) =>
  `<tr><td><code>${tid}</code></td><td><a class="task" href="${href}">Define the contract</a></td>` +
  `<td><span class="badge badge--good tstatus">${status}</span></td><td><code>spike</code></td></tr>`;

const tablePage = (status: string) =>
  `<html><body><div class="meta-row"><span><b>Last updated</b> — 2026-10-13</span></div>\n` +
  `<!-- template: ${tableRow(REPORT_HREF, 'M11·NN', 'Open')} -->\n` +
  `<table><tbody>${tableRow(REPORT_HREF, 'M11·01', status)}\n` +
  `${tableRow('m11.1-timeline/feature-other.html', 'M11·02', 'Ready')}</tbody></table></body></html>`;

const hub =
  `<html><body><div class="meta-row"><span><b>Progress</b> — 0 Done · 2 active</span>` +
  `<span><b>Last updated</b> — 2026-10-11</span></div>` +
  `<table><tr><td><a href="m11/index.html">M11</a></td><td>0 Done · 2 active</td></tr></table></body></html>`;

describe('row and date helpers', () => {
  it('flips only the row linking the report, never a commented template', () => {
    const page = milestonePage('Ready');
    const directory = '/repo/docs/tasks/m11';
    const result = updateCatalogRowForReport(
      page,
      directory,
      path.join(directory, REPORT_HREF),
      'Done',
    );
    expect(result).toMatchObject({ found: true, changed: true });
    expect(result.content).toContain(
      `<span class="tid">M11.1&middot;1</span><span>Define the contract</span><span class="ttype">spike</span><span class="badge badge--good tstatus">Done</span>`,
    );
    expect(result.content).toContain(`<span class="tid">M11.1·N</span>`);
    expect(result.content).toContain('tstatus">Open</span></a></li> -->');
    expect(result.content).toContain(
      'M11.1&middot;2</span><span>Define the contract</span><span class="ttype">spike</span><span class="badge badge--good tstatus">Ready',
    );
  });

  it('matches an href written with ./ or percent-encoding, and reports a row already Done as found', () => {
    const directory = '/repo/docs/tasks/m11';
    const encoded = row('./m11.1-timeline/task-define%2Dcontract.html', 'X', 'Done');
    const result = updateCatalogRowForReport(
      encoded,
      directory,
      path.join(directory, REPORT_HREF),
      'Done',
    );
    expect(result).toMatchObject({ found: true, changed: false });
    expect(
      updateCatalogRowForReport(encoded, directory, '/repo/docs/tasks/other.html', 'Done').found,
    ).toBe(false);
  });

  it('flips the badge in the cell beside the link of a table row, never a commented template', () => {
    const directory = '/repo/docs/tasks/m11';
    const result = updateCatalogRowForReport(
      tablePage('Ready'),
      directory,
      path.join(directory, REPORT_HREF),
      'Done',
    );
    expect(result).toMatchObject({ found: true, changed: true });
    expect(result.content).toContain(
      `M11·01</code></td><td><a class="task" href="${REPORT_HREF}">Define the contract</a></td>` +
        `<td><span class="badge badge--good tstatus">Done</span></td>`,
    );
    expect(result.content).toContain('M11·NN');
    expect(result.content).toContain(
      'tstatus">Open</span></td><td><code>spike</code></td></tr> -->',
    );
    expect(result.content).toContain(
      'feature-other.html">Define the contract</a></td><td><span class="badge badge--good tstatus">Ready',
    );
    expect(
      updateCatalogRowForReport(
        tablePage('Done'),
        directory,
        path.join(directory, REPORT_HREF),
        'Done',
      ),
    ).toMatchObject({ found: true, changed: false });
  });

  it('refreshes every Last updated date and nothing else', () => {
    expect(refreshLastUpdated(milestonePage('Ready'), '2026-10-16')).toContain(
      '<b>Last updated</b> — 2026-10-16',
    );
    expect(refreshLastUpdated('<b>Updated</b> — 2026-10-13', '2026-10-16')).toBe(
      '<b>Updated</b> — 2026-10-13',
    );
  });
});

describe('Done on a split catalog', () => {
  let repo: string;
  const git = (...args: string[]) => execFileAsync('git', args, { cwd: repo });

  beforeEach(async () => {
    repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-done-split-')));
    await git('init', '-q', '-b', 'main');
    await git('config', 'user.name', 'Baymax Committer');
    await git('config', 'user.email', 'committer@baymax.dev');
    await fs.mkdir(path.join(repo, 'docs', 'tasks', 'm11', 'm11.1-timeline'), { recursive: true });
    await fs.writeFile(path.join(repo, 'docs', 'tasks', 'index.html'), hub);
    await fs.writeFile(
      path.join(repo, 'docs', 'tasks', 'm11', 'index.html'),
      milestonePage('Ready'),
    );
    await fs.writeFile(path.join(repo, 'docs', 'tasks', 'm11', REPORT_HREF), report('QA'));
    await git('add', '.');
    await git('commit', '-q', '-m', 'initial');
  });

  afterEach(async () => {
    await fs.rm(repo, { recursive: true, force: true });
  });

  const done = () =>
    mutatePostPushDone({
      taskFilePath: path.join('docs', 'tasks', 'm11', REPORT_HREF),
      workingDirectory: repo,
      skipPush: true,
      now: new Date(2026, 9, 16, 12),
    });

  it('flips the row on the milestone page, runs the recount script and commits the catalog', async () => {
    await fs.mkdir(path.join(repo, 'scripts'));
    // A stand-in for the repository's own recount: rewrites both tallies and dates, and strays.
    await fs.writeFile(
      path.join(repo, 'scripts', 'recount-tasks.mjs'),
      [
        "import fs from 'node:fs';",
        "const page = 'docs/tasks/m11/index.html';",
        "fs.writeFileSync(page, fs.readFileSync(page, 'utf8').replace('0 Done · 2 active', '1 Done · 1 active'));",
        "const hub = 'docs/tasks/index.html';",
        "fs.writeFileSync(hub, fs.readFileSync(hub, 'utf8').replaceAll('0 Done · 2 active', '1 Done · 1 active'));",
        "fs.writeFileSync('stray.txt', 'not the catalog');",
      ].join('\n'),
    );
    await git('add', 'scripts');
    await git('commit', '-q', '-m', 'recount script');

    const result = await done();
    expect(result.success).toBe(true);
    // The report, the milestone page whose row flipped, and the hub the recount rewrote.
    expect(result.updatedFiles.sort()).toEqual([
      'docs/tasks/index.html',
      'docs/tasks/m11/index.html',
      `docs/tasks/m11/${REPORT_HREF}`,
    ]);
    const page = await fs.readFile(path.join(repo, 'docs', 'tasks', 'm11', 'index.html'), 'utf8');
    expect(page).toContain(
      'M11.1&middot;1</span><span>Define the contract</span><span class="ttype">spike</span><span class="badge badge--good tstatus">Done',
    );
    expect(page).toContain('1 Done · 1 active');
    expect(await fs.readFile(path.join(repo, 'docs', 'tasks', 'index.html'), 'utf8')).toContain(
      '1 Done · 1 active',
    );
    await expect(fs.access(path.join(repo, 'stray.txt'))).rejects.toThrow();
    expect(result.warnings?.join('\n')).toContain(
      'changed files outside the catalog, put back: stray.txt',
    );
    const { stdout } = await git('show', '--name-only', '--format=', 'HEAD');
    expect(stdout.trim().split('\n').sort()).toEqual([
      'docs/tasks/index.html',
      'docs/tasks/m11/index.html',
      `docs/tasks/m11/${REPORT_HREF}`,
    ]);
    expect((await git('status', '--porcelain')).stdout).toBe('');
  });

  it('without a recount script, refreshes the Last updated dates and says the tallies were not recounted', async () => {
    const result = await done();
    expect(result.success).toBe(true);
    const page = await fs.readFile(path.join(repo, 'docs', 'tasks', 'm11', 'index.html'), 'utf8');
    expect(page).toContain('tstatus">Done</span></a></li><li>');
    expect(page).toContain('<b>Last updated</b> — 2026-10-16');
    expect(page).toContain('0 Done · 2 active');
    expect(await fs.readFile(path.join(repo, 'docs', 'tasks', 'index.html'), 'utf8')).toContain(
      '<b>Last updated</b> — 2026-10-16',
    );
    expect(result.warnings?.join('\n')).toContain('the catalog tallies were not recounted');
  });

  it('flips and commits the row of a table milestone page', async () => {
    await fs.writeFile(path.join(repo, 'docs', 'tasks', 'm11', 'index.html'), tablePage('Ready'));
    await git('commit', '-q', '-am', 'table catalog');
    const result = await done();
    expect(result.success).toBe(true);
    expect(result.updatedFiles).toContain('docs/tasks/m11/index.html');
    const page = await fs.readFile(path.join(repo, 'docs', 'tasks', 'm11', 'index.html'), 'utf8');
    expect(page).toContain(
      `${REPORT_HREF}">Define the contract</a></td><td><span class="badge badge--good tstatus">Done`,
    );
    expect(page).toContain('<b>Last updated</b> — 2026-10-16');
    const { stdout } = await git('show', '--name-only', '--format=', 'HEAD');
    expect(stdout).toContain('docs/tasks/m11/index.html');
  });

  it('warns and changes no catalog page when no row links the report', async () => {
    await fs.writeFile(
      path.join(repo, 'docs', 'tasks', 'm11', 'index.html'),
      milestonePage('Ready').replaceAll(REPORT_HREF, 'm11.1-timeline/elsewhere.html'),
    );
    await git('commit', '-q', '-am', 'unlink');
    const result = await done();
    expect(result.success).toBe(true);
    expect(result.updatedFiles).toEqual([`docs/tasks/m11/${REPORT_HREF}`]);
    expect(result.warnings?.join('\n')).toMatch(
      /has no row in docs\/tasks\/index\.html|No catalog row links/,
    );
  });
});
