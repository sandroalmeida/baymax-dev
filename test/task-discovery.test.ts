import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { discoverTaskCatalog, parseTaskDocument, UNGROUPED_ID } from '../src/catalog/parser.js';
import { buildApp } from '../src/server/app.js';
import { createDaemonServer, DAEMON_LOGGER, startServer } from '../src/server/index.js';

const report = (idMarkup: string, title: string, status = 'Open', eyebrow = 'Issue · Task') =>
  `<html><body><div class="eyebrow">${eyebrow}</div><h1>${title}</h1><div class="meta-row">` +
  `<span><b>ID</b> — ${idMarkup}</span>` +
  `<span><b>Status</b> <span class="badge">${status}</span></span></div></body></html>`;

describe('parseTaskDocument ID extraction', () => {
  it('reads a plain-text ID unchanged', () => {
    expect(parseTaskDocument(report('#M6.3·1', 'Plain')).id).toBe('#M6.3·1');
    expect(parseTaskDocument(report('#178', 'Plain')).id).toBe('#178');
  });

  it('reads an ID wrapped in <code>', () => {
    expect(parseTaskDocument(report('<code>M11·19</code>', 'Code')).id).toBe('M11·19');
  });

  it('reads an ID wrapped in a link around <code>', () => {
    const markup = '<a href="https://github.com/o/r/issues/243"><code>#243</code></a>';
    expect(parseTaskDocument(report(markup, 'Link')).id).toBe('#243');
  });
});

describe('discoverTaskCatalog', () => {
  let tasksDir: string;

  const write = async (relative: string, content: string) => {
    const file = path.join(tasksDir, relative);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content, 'utf-8');
  };

  beforeEach(async () => {
    tasksDir = await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-discovery-'));
  });

  afterEach(async () => {
    await fs.rm(tasksDir, { recursive: true, force: true });
  });

  it('lists only task-, bug- and feature- HTML files', async () => {
    await write('m1/task-a.html', report('#1', 'Task A'));
    await write('m1/bug-b.html', report('#2', 'Bug B', 'Open', 'Issue · Bug report'));
    await write('m1/feature-c.html', report('#3', 'Feature C', 'Open', 'Issue · Feature request'));
    await write('m1/index.html', report('#4', 'Hub'));
    await write('m1/notes-task.html', report('#5', 'Not a task'));
    await write('m1/task-d.md', 'not html');
    await write('m1/theme.css', 'body {}');

    const catalog = await discoverTaskCatalog(tasksDir);
    const tasks = catalog.milestones.flatMap((m) => m.groups.flatMap((g) => g.tasks));
    expect(tasks.map((t) => t.href)).toEqual([
      'm1/bug-b.html',
      'm1/feature-c.html',
      'm1/task-a.html',
    ]);
    expect(tasks.map((t) => t.type)).toEqual(['bug', 'feature', 'task']);
    expect(catalog.warnings).toEqual([]);
  });

  it('groups by milestone folder and nested group folders, with IDs from each file', async () => {
    await write('m6/m6.3-live-cockpit/task-x.html', report('#M6.3·1', 'X', 'Done'));
    await write('m6/m6.3-live-cockpit/deep/task-y.html', report('<code>M6·9</code>', 'Y'));
    await write('m6/task-direct.html', report('#M6·0', 'Direct'));
    await write('task-root.html', report('#R1', 'Root'));

    const catalog = await discoverTaskCatalog(tasksDir);
    expect(catalog.milestones.map((m) => [m.id, m.title])).toEqual([
      ['m6', 'm6'],
      [UNGROUPED_ID, 'Ungrouped'],
    ]);
    const m6 = catalog.milestones[0];
    expect(m6.groups.map((g) => [g.id, g.title])).toEqual([
      ['m6', 'm6'],
      ['m6/m6.3-live-cockpit', 'm6.3-live-cockpit'],
      ['m6/m6.3-live-cockpit/deep', 'deep'],
    ]);
    expect(m6.groups[1].tasks[0]).toMatchObject({
      id: 'M6.3·1',
      title: 'X',
      status: 'Done',
      href: 'm6/m6.3-live-cockpit/task-x.html',
      resolvedPath: path.join(tasksDir, 'm6', 'm6.3-live-cockpit', 'task-x.html'),
    });
    expect(m6.groups[2].tasks[0].id).toBe('M6·9');
    expect(catalog.milestones[1].groups[0].tasks.map((t) => t.href)).toEqual(['task-root.html']);
  });

  it('sorts folders and files naturally', async () => {
    await write('m10/task-1.html', report('#10', 'Ten'));
    await write('m2/task-103.html', report('#103', 'One hundred three'));
    await write('m2/task-17.html', report('#17', 'Seventeen'));
    await write('m2/task-9.html', report('#9', 'Nine'));

    const catalog = await discoverTaskCatalog(tasksDir);
    expect(catalog.milestones.map((m) => m.id)).toEqual(['m2', 'm10']);
    expect(catalog.milestones[0].groups[0].tasks.map((t) => t.href)).toEqual([
      'm2/task-9.html',
      'm2/task-17.html',
      'm2/task-103.html',
    ]);
  });

  it('does not depend on index.html content', async () => {
    await write('m1/task-a.html', report('#1', 'Task A'));
    const withoutIndex = await discoverTaskCatalog(tasksDir);
    await write('index.html', '<section class="ms" id="other"><a class="task" href="x.html">');
    await write('m1/index.html', '<table><tr><td>unrelated</td></tr></table>');
    expect(await discoverTaskCatalog(tasksDir)).toEqual(withoutIndex);
  });

  it('reports task files without an ID or title as structured issues', async () => {
    await write('m1/task-good.html', report('#1', 'Good'));
    await write('m1/task-no-id.html', '<h1>No ID here</h1>');
    await write('m1/task-empty.html', '');
    await write('m1/task-no-title.html', '<div class="meta-row"><span><b>ID</b> — #7</span></div>');

    const catalog = await discoverTaskCatalog(tasksDir);
    const tasks = catalog.milestones.flatMap((m) => m.groups.flatMap((g) => g.tasks));
    expect(tasks.map((t) => t.href)).toEqual(['m1/task-good.html']);
    expect(catalog.warnings).toEqual([
      {
        kind: 'missing-id',
        files: ['m1/task-empty.html'],
        message: 'Skipped m1/task-empty.html: missing ID in the report header',
      },
      {
        kind: 'missing-id',
        files: ['m1/task-no-id.html'],
        message: 'Skipped m1/task-no-id.html: missing ID in the report header',
      },
      {
        kind: 'missing-title',
        files: ['m1/task-no-title.html'],
        message: 'Skipped m1/task-no-title.html: missing title in the report header',
      },
    ]);
  });

  it('reports an unreadable folder and an unreadable task file as structured issues', async () => {
    await write('m1/task-good.html', report('#1', 'Good'));
    await write('m2/task-hidden.html', report('#2', 'Hidden'));
    await write('m3/task-locked.html', report('#3', 'Locked'));
    await fs.chmod(path.join(tasksDir, 'm2'), 0o000);
    await fs.chmod(path.join(tasksDir, 'm3', 'task-locked.html'), 0o000);
    try {
      const catalog = await discoverTaskCatalog(tasksDir);
      const tasks = catalog.milestones.flatMap((m) => m.groups.flatMap((g) => g.tasks));
      expect(tasks.map((t) => t.href)).toEqual(['m1/task-good.html']);
      expect(catalog.warnings.map(({ kind, files }) => ({ kind, files }))).toEqual([
        { kind: 'unreadable', files: ['m2'] },
        { kind: 'unreadable', files: ['m3/task-locked.html'] },
      ]);
      expect(catalog.warnings[0].message).toMatch(/^Could not read m2: EACCES/);
      expect(catalog.warnings[1].message).toMatch(/^Could not read m3\/task-locked.html: EACCES/);
    } finally {
      await fs.chmod(path.join(tasksDir, 'm2'), 0o755);
      await fs.chmod(path.join(tasksDir, 'm3', 'task-locked.html'), 0o644);
    }
  });

  it('reports task IDs shared by several files and keeps every file listed', async () => {
    await write('m3/task-184-first.html', report('#184', 'First'));
    await write('m4/task-184-second.html', report('184', 'Second'));
    await write('m4/task-tbd-a.html', report('#TBD', 'A'));
    await write('m5/task-tbd-b.html', report('#tbd', 'B'));
    await write('m5/task-tbd-c.html', report('#TBD', 'C'));
    await write('m5/task-unique.html', report('#185', 'Unique'));

    const catalog = await discoverTaskCatalog(tasksDir);
    const tasks = catalog.milestones.flatMap((m) => m.groups.flatMap((g) => g.tasks));
    expect(tasks).toHaveLength(6);
    expect(catalog.warnings).toEqual([
      {
        kind: 'duplicate-id',
        id: '184',
        files: ['m3/task-184-first.html', 'm4/task-184-second.html'],
        message: 'Duplicate ID 184 in 2 files: m3/task-184-first.html, m4/task-184-second.html',
      },
      {
        kind: 'duplicate-id',
        id: 'TBD',
        files: ['m4/task-tbd-a.html', 'm5/task-tbd-b.html', 'm5/task-tbd-c.html'],
        message:
          'Duplicate ID TBD in 3 files: m4/task-tbd-a.html, m5/task-tbd-b.html, m5/task-tbd-c.html',
      },
    ]);
  });

  it('reports nothing for a catalog without issues', async () => {
    await write('m1/task-a.html', report('#1', 'A'));
    await write('m1/task-b.html', report('#2', 'B'));
    expect((await discoverTaskCatalog(tasksDir)).warnings).toEqual([]);
  });

  it('does not follow symlinks', async () => {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-discovery-outside-'));
    try {
      await fs.writeFile(path.join(outside, 'task-escape.html'), report('#X', 'Escape'));
      await fs.symlink(outside, path.join(tasksDir, 'linked'));
      await fs.symlink(
        path.join(outside, 'task-escape.html'),
        path.join(tasksDir, 'task-link.html'),
      );
      const catalog = await discoverTaskCatalog(tasksDir);
      expect(catalog.milestones).toEqual([]);
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it('rejects a missing tasks directory', async () => {
    await expect(discoverTaskCatalog(path.join(tasksDir, 'missing'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });
});

describe('discovered tasks through the daemon', () => {
  let directory: string;

  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-discovery-daemon-'));
  });

  afterEach(async () => {
    await fs.rm(directory, { recursive: true, force: true });
  });

  it('stages discovered tasks with wrapped IDs and resolves them by ID without an index', async () => {
    const root = path.join(directory, 'repo');
    const tasks = path.join(root, 'docs', 'tasks');
    await fs.mkdir(path.join(tasks, 'm11-agent'), { recursive: true });
    execFileSync('git', ['init', '-q', root]);
    // Registration still checks that an index exists; its content plays no part in discovery.
    await fs.writeFile(path.join(tasks, 'index.html'), '<table><tr><td>hub</td></tr></table>');
    await fs.writeFile(
      path.join(tasks, 'm11-agent', 'task-19-code-id.html'),
      report('<code>M11·19</code>', 'Code-wrapped ID', 'Ready'),
    );
    await fs.writeFile(
      path.join(tasks, 'm11-agent', 'feature-243-link-id.html'),
      report(
        '<a href="https://github.com/o/r/issues/243"><code>#243</code></a>',
        'Link-wrapped ID',
        'Open',
        'Issue · Feature request',
      ),
    );

    const daemon = createDaemonServer({ dbPath: path.join(directory, 'baymax.db'), port: 0 });
    await daemon.start();
    try {
      const projectId = (
        await daemon.app.inject({ method: 'POST', url: '/api/projects', payload: { path: root } })
      ).json().data.id as string;

      const catalogRes = await daemon.app.inject({
        method: 'GET',
        url: `/api/projects/${projectId}/catalogs`,
      });
      expect(catalogRes.statusCode).toBe(200);
      const group = catalogRes.json().data.catalog.milestones[0].groups[0];
      const discovered = group.tasks as Array<{ id: string; href: string }>;
      expect(discovered.map((t) => t.id)).toEqual(['243', 'M11·19']);

      const staged = await daemon.app.inject({
        method: 'POST',
        url: '/api/queue/stage',
        payload: {
          projectId,
          tasks: discovered.map((t) => ({
            id: t.id,
            href: t.href,
            milestoneId: group.id,
            milestoneTitle: group.title,
          })),
        },
      });
      expect(staged.statusCode).toBe(201);
      expect(
        (staged.json().data.items as Array<{ title: string }>).map((item) => item.title),
      ).toEqual(['Link-wrapped ID', 'Code-wrapped ID']);

      const byId = await daemon.app.inject({
        method: 'GET',
        url: `/api/tasks/${encodeURIComponent('M11·19')}?projectId=${projectId}`,
      });
      expect(byId.statusCode).toBe(200);
    } finally {
      await daemon.stop();
    }
  });
});

describe('catalog discovery logging', () => {
  let docsRoot: string;

  beforeEach(async () => {
    docsRoot = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-discovery-log-')), 'docs');
    await fs.mkdir(path.join(docsRoot, 'tasks', 'm1'), { recursive: true });
    await fs.writeFile(path.join(docsRoot, 'tasks', 'm1', 'task-ok.html'), report('#1', 'Ok'));
  });

  afterEach(async () => {
    await fs.rm(path.dirname(docsRoot), { recursive: true, force: true });
  });

  const catalogLogLines = async () => {
    const lines: Array<{ msg?: string; issueCount?: number; issues?: string[] }> = [];
    // The daemon's own logger settings, with the output captured instead of written to stdout.
    const app = buildApp({
      docsRoot,
      logger: {
        ...DAEMON_LOGGER,
        stream: { write: (line: string) => lines.push(JSON.parse(line)) },
      },
    });
    await app.ready();
    try {
      const res = await app.inject({ method: 'GET', url: '/api/projects/active/catalogs' });
      expect(res.statusCode).toBe(200);
    } finally {
      await app.close();
    }
    return lines.filter((line) => line.msg === 'Task catalog discovery found issues');
  };

  it('logs the discovery issues once per catalog request', async () => {
    await fs.writeFile(path.join(docsRoot, 'tasks', 'm1', 'task-no-id.html'), '<h1>No ID</h1>');
    const logged = await catalogLogLines();
    expect(logged).toHaveLength(1);
    expect(logged[0].issueCount).toBe(1);
    expect(logged[0].issues).toEqual([
      'Skipped m1/task-no-id.html: missing ID in the report header',
    ]);
  });

  it('logs nothing when discovery finds no issues', async () => {
    expect(await catalogLogLines()).toEqual([]);
  });
});

describe('daemon entry point logging', () => {
  it('starts the daemon with a warn-level logger unless the caller passes one', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-daemon-logger-'));
    const daemon = await startServer({
      host: '127.0.0.1',
      port: 0,
      dbPath: path.join(directory, 'baymax.db'),
    });
    try {
      expect(DAEMON_LOGGER).toEqual({ level: 'warn' });
      expect(daemon.app.log.level).toBe('warn');
    } finally {
      await daemon.stop();
      await fs.rm(directory, { recursive: true, force: true });
    }
  });
});
