import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  discoverMilestones,
  findGitRoot,
  parseCatalogHub,
  stripHtml,
} from '../src/catalog/index.js';

describe('Window Tide Catalog Parser & Milestone Discovery (M2.2·1)', () => {
  let tempDir: string;

  beforeEach(async () => {
    const rawTemp = await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-catalog-parser-test-'));
    tempDir = await fs.realpath(rawTemp);
  });

  afterEach(async () => {
    try {
      await fs.rm(tempDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup error
    }
  });

  describe('HTML text & entity decoding helper (stripHtml)', () => {
    it('strips nested HTML tags properly', () => {
      expect(stripHtml('<p>Hello <b>World</b>!</p>')).toBe('Hello World!');
      expect(stripHtml('<span class="badge">Open</span>')).toBe('Open');
    });

    it('decodes standard HTML entities', () => {
      expect(stripHtml('AT&amp;T &lt;Tag&gt; &quot;Quotes&quot; &#39;Single&#39;')).toBe(
        'AT&T <Tag> "Quotes" \'Single\'',
      );
      expect(stripHtml('Dash &mdash; En &ndash; Space&nbsp;Here')).toBe('Dash — En – Space Here');
    });

    it('decodes task-ID separators and numeric entities once, leaving unknown ones', () => {
      expect(stripHtml('<span class="tid">M11.1&middot;1</span>')).toBe('M11.1·1');
      expect(stripHtml('M2&#183;3 M2&#xB7;4')).toBe('M2·3 M2·4');
      expect(stripHtml('&amp;lt;b&amp;gt; &unknown;')).toBe('&lt;b&gt; &unknown;');
    });

    it('handles empty, null, or whitespace-only strings gracefully', () => {
      expect(stripHtml('')).toBe('');
      // @ts-expect-error test invalid runtime inputs
      expect(stripHtml(null)).toBe('');
      // @ts-expect-error test invalid runtime inputs
      expect(stripHtml(undefined)).toBe('');
      expect(stripHtml('   \n  \t  ')).toBe('');
    });
  });

  // A frozen copy of this repository's single-page hub from before the per-milestone split, so
  // these tests pin a large real catalog without breaking whenever the live docs change.
  describe('Real Catalog Hub Parsing (frozen pre-split docs/tasks/index.html)', () => {
    const catalogPath = path.join(
      import.meta.dirname,
      'fixtures',
      'catalog-hub',
      'pre-split-index.html',
    );
    let catalogHtml: string;

    beforeEach(async () => {
      catalogHtml = await fs.readFile(catalogPath, 'utf-8');
    });

    it('extracts top-level catalog hub header metadata', () => {
      const hub = parseCatalogHub(catalogHtml, catalogPath);

      expect(hub.filePath).toBe(catalogPath);
      expect(hub.title).toBe('Implementation tasks — Baymax');
      expect(hub.lastUpdated).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(hub.owner).toBe('Sandro Almeida');
      expect(hub.reportCountSummary).toMatch(/\d+ total/);
      expect(hub.status).toBe('Active');
      expect(hub.companions).toEqual(['../implementation-plan.html', '../index.html']);
    });

    it('extracts the nine implementation milestones and the ad-hoc reports section', () => {
      const hub = parseCatalogHub(catalogHtml, catalogPath);

      expect(hub.milestones.map((milestone) => milestone.id)).toEqual([
        'm1',
        'm2',
        'm3',
        'm4',
        'm5',
        'm6',
        'm7',
        'm8',
        'm9',
        'ad-hoc',
      ]);

      const [m1, m2, m3, m4, m5, m6, m7, m8, m9] = hub.milestones;

      expect(m1.id).toBe('m1');
      expect(m1.title).toContain('M1 — Foundation & Process Supervisor');
      expect(m1.weeks).toBe('weeks 1–3');
      expect(m1.status).toBe('Done');
      expect(m1.goal).toContain('Project skeleton, SQLite store');

      expect(m2.id).toBe('m2');
      expect(m2.title).toContain('M2 — Catalog Parser & Task State Engine');
      expect(m2.weeks).toBe('weeks 4–5');
      expect(['In progress', 'Done']).toContain(m2.status);
      expect(m2.goal).toContain('Discover Window Tide task documents');

      expect(m3.id).toBe('m3');
      expect(m3.title).toContain('M3 — Pipeline Engine & Serial Drain Loop');
      expect(m3.weeks).toBe('weeks 6–8');
      expect(['Open', 'In progress', 'Done']).toContain(m3.status);

      expect(m4.id).toBe('m4');
      expect(m4.title).toContain('M4 — Planning Queue & Web Cockpit UI');
      expect(m4.weeks).toBe('weeks 9–10');
      expect(['Open', 'In progress', 'Done']).toContain(m4.status);

      expect(m5.id).toBe('m5');
      expect(m5.title).toContain('M5 — Home-Lab Integration & Cost Attribution Ledger');
      expect(m5.weeks).toBe('weeks 11–12');
      expect(['Open', 'In progress', 'Done']).toContain(m5.status);

      expect(m6.id).toBe('m6');
      expect(m6.title).toContain('M6 — Production Polishing');
      expect(m6.weeks).toBe('after M5');
      expect(['Open', 'In progress', 'Done']).toContain(m6.status);
      expect(m6.groups).toHaveLength(4);
      const declaredM6 = Number(/M6: (\d+)/.exec(hub.reportCountSummary ?? '')?.[1]);
      expect(declaredM6).toBeGreaterThan(0);
      expect(m6.groups.flatMap((group) => group.tasks)).toHaveLength(declaredM6);

      expect(m7.id).toBe('m7');
      expect(m7.title).toContain('M7 — Pipeline Management');
      expect(m7.weeks).toBe('after M6');
      expect(m7.groups).toHaveLength(4);
      const declaredM7 = Number(/M7: (\d+)/.exec(hub.reportCountSummary ?? '')?.[1]);
      expect(declaredM7).toBeGreaterThan(0);
      expect(m7.groups.flatMap((group) => group.tasks)).toHaveLength(declaredM7);

      expect(m8.id).toBe('m8');
      expect(m8.title).toContain('M8 — Agent Sessions');
      expect(m8.weeks).toBe('after M7');
      expect(m8.groups).toHaveLength(7);
      const declaredM8 = Number(/M8: (\d+)/.exec(hub.reportCountSummary ?? '')?.[1]);
      expect(declaredM8).toBeGreaterThan(0);
      expect(m8.groups.flatMap((group) => group.tasks)).toHaveLength(declaredM8);

      expect(m9.id).toBe('m9');
      expect(m9.title).toContain('M9 — Review Integrity');
      expect(m9.weeks).toBe('after M8');
      expect(m9.groups).toHaveLength(4);
      const declaredM9 = Number(/M9: (\d+)/.exec(hub.reportCountSummary ?? '')?.[1]);
      expect(declaredM9).toBeGreaterThan(0);
      expect(m9.groups.flatMap((group) => group.tasks)).toHaveLength(declaredM9);
    });

    it('extracts all task groups and task rows with accurate properties', () => {
      const hub = parseCatalogHub(catalogHtml, catalogPath);

      // Verify M1 groups
      const m1 = hub.milestones[0];
      expect(m1.groups.length).toBeGreaterThanOrEqual(5);

      const m1_0 = m1.groups.find((g) => g.id === 'm1.0');
      expect(m1_0).toBeDefined();
      expect(m1_0?.title).toBe('M1.0 — Project skeleton & toolchain');
      expect(m1_0?.deps).toBe('deps: —');
      expect(m1_0?.tasks).toHaveLength(5);

      const t1 = m1_0?.tasks[0];
      expect(t1?.id).toBe('M1.0·1');
      expect(t1?.title).toBe('Initialize project dependencies and toolchain');
      expect(t1?.status).toBe('Done');
      expect(t1?.type).toBe('task');
      expect(t1?.href).toBe(
        'm1/m1.0-project-skeleton-toolchain/task-initialize-project-dependencies.html',
      );
      expect(path.isAbsolute(t1?.resolvedPath ?? '')).toBe(true);

      // Verify M2 groups
      const m2 = hub.milestones[1];
      const m2_1 = m2.groups.find((g) => g.id === 'm2.1');
      expect(m2_1).toBeDefined();
      expect(m2_1?.title).toBe('M2.1 — Git environment & safety validator');
      expect(m2_1?.tasks).toHaveLength(3);
      // M2.1 tasks were completed and marked Done in catalog index
      expect(m2_1?.tasks.every((t) => t.status === 'Done')).toBe(true);

      const m2_2 = m2.groups.find((g) => g.id === 'm2.2');
      expect(m2_2).toBeDefined();
      expect(m2_2?.title).toBe('M2.2 — Window Tide catalog & task parser');
      expect(m2_2?.tasks).toHaveLength(4);

      const currentTask = m2_2?.tasks.find((t) => t.id === 'M2.2·1');
      expect(currentTask).toBeDefined();
      expect(currentTask?.title).toBe('Catalog parser milestone discovery');
    });

    it('tallies total task count across all milestones matching the catalog summary', () => {
      const hub = parseCatalogHub(catalogHtml, catalogPath);
      const totalTasks = hub.milestones.reduce(
        (sum, m) => sum + m.groups.reduce((gSum, g) => gSum + g.tasks.length, 0),
        0,
      );
      const declaredTotal = Number(/(\d+) total/.exec(hub.reportCountSummary ?? '')?.[1]);
      expect(declaredTotal).toBeGreaterThan(0);
      expect(totalTasks).toBe(declaredTotal);
    });
  });

  describe('Synthetic Fixtures & Split Catalog Link Discovery', () => {
    it('discovers child milestone catalog links within milestone sections', () => {
      const syntheticHtml = `
<!doctype html>
<html>
<head><title>Synthetic Catalog Hub</title></head>
<body>
  <h1>Synthetic Catalog Hub</h1>
  <div class="meta-row">
    <span><b>Owner</b> — Test Team</span>
    <span><b>Reports</b> — 2 total</span>
    <span><b>Status</b> <span class="badge badge--slate">Active</span></span>
  </div>

  <section class="ms" id="ms-alpha">
    <h2>
      Alpha Milestone
      <span class="ms-weeks">weeks 1–2</span>
      <span class="badge badge--good">In progress</span>
    </h2>
    <p class="goal"><b>Goal:</b> Test goal Alpha</p>
    <p><a href="ms-alpha/index.html">Child Catalog for Alpha</a></p>
    <div class="group">
      <h3 id="alpha.1">Group Alpha 1</h3>
      <p class="deps">deps: none</p>
      <ul class="tasks">
        <li><a class="task" href="alpha/task-1.html"><span class="tid">A.1</span><span class="ttitle">Task One</span><span class="badge badge--good tstatus">Done</span><span class="ttype">feature</span></a></li>
      </ul>
    </div>
  </section>

  <section class="ms" id="ms-beta">
    <h2>
      Beta Milestone
      <span class="ms-weeks">weeks 3–4</span>
      <span class="badge">Open</span>
    </h2>
    <p class="goal"><b>Goal:</b> Test goal Beta</p>
    <p><a href="ms-beta/index.html">Child Catalog for Beta</a></p>
    <div class="group">
      <h3 id="beta.1">Group Beta 1</h3>
      <p class="deps">deps: alpha.1</p>
      <ul class="tasks">
        <li><a class="task" href="beta/task-2.html"><span class="tid">B.1</span><span class="ttitle">Task Two</span><span class="badge tstatus">Open</span><span class="ttype">task</span></a></li>
      </ul>
    </div>
  </section>
</body>
</html>
      `;

      const hub = parseCatalogHub(syntheticHtml, '/virtual/catalog/index.html');
      expect(hub.title).toBe('Synthetic Catalog Hub');
      expect(hub.milestones).toHaveLength(2);
      expect(hub.milestones[0].childCatalogHref).toBe('ms-alpha/index.html');
      expect(hub.milestones[1].childCatalogHref).toBe('ms-beta/index.html');
      expect(hub.childCatalogs).toEqual(['ms-alpha/index.html', 'ms-beta/index.html']);
    });

    it('handles malformed HTML, missing attributes, and empty inputs gracefully', () => {
      // Empty input
      const emptyResult = parseCatalogHub('', '/virtual/empty/index.html');
      expect(emptyResult.filePath).toBe('/virtual/empty/index.html');
      expect(emptyResult.title).toBe('');
      expect(emptyResult.companions).toEqual([]);
      expect(emptyResult.milestones).toEqual([]);
      expect(emptyResult.childCatalogs).toEqual([]);

      // Non-string input
      // @ts-expect-error testing invalid argument runtime safety
      const nullResult = parseCatalogHub(null, '/virtual/null/index.html');
      expect(nullResult.milestones).toEqual([]);

      // Malformed HTML with missing closing tags
      const malformedHtml = `
      <section class="ms" id="broken-ms">
        <h2>Unclosed Milestone
        <div class="group">
          <h3 id="broken.g">Broken Group
          <a class="task" href="broken.html">
            <span class="tid">X.1</span>
            <span class="ttitle">Broken Task</span>
      `;
      const brokenResult = parseCatalogHub(malformedHtml, '/virtual/broken/index.html');
      expect(brokenResult.milestones.length).toBeGreaterThanOrEqual(1);
      const brokenMs = brokenResult.milestones[0];
      expect(brokenMs.id).toBe('broken-ms');
      expect(brokenMs.groups).toHaveLength(1);
      expect(brokenMs.groups[0].tasks).toHaveLength(1);
      expect(brokenMs.groups[0].tasks[0].id).toBe('X.1');
      expect(brokenMs.groups[0].tasks[0].title).toBe('Broken Task');
    });
  });

  describe('Filesystem Milestone Discovery (discoverMilestones)', () => {
    it('discovers and parses a catalog at an explicit repository path', async () => {
      const hub = await discoverMilestones(
        path.join(await findGitRoot(process.cwd()), 'docs', 'tasks', 'index.html'),
      );
      expect(hub.milestones.map((milestone) => milestone.id)).toContain('ad-hoc');
      expect(hub.title).toBe('Implementation tasks — Baymax');
      expect(hub.filePath).toContain(path.join('docs', 'tasks', 'index.html'));
      expect(hub.childCatalogs).toContain('m1/index.html');
    });

    it('discovers catalog at an explicit custom file path', async () => {
      const customPath = path.join(tempDir, 'custom-catalog.html');
      await fs.writeFile(
        customPath,
        `
        <!doctype html>
        <html><head><title>Custom Tasks</title></head>
        <body>
          <h1>Custom Tasks</h1>
          <section class="ms" id="custom-m1">
            <h2>Custom Milestone 1 <span class="badge">Open</span></h2>
            <div class="group">
              <h3 id="c1">Group 1</h3>
              <a class="task" href="task-custom.html"><span class="tid">C.1</span><span class="ttitle">Custom Task</span></a>
            </div>
          </section>
        </body>
        </html>
        `,
        'utf-8',
      );

      const hub = await discoverMilestones(customPath);
      expect(hub.filePath).toBe(customPath);
      expect(hub.title).toBe('Custom Tasks');
      expect(hub.milestones).toHaveLength(1);
      expect(hub.milestones[0].id).toBe('custom-m1');
      expect(hub.milestones[0].groups[0].tasks[0].id).toBe('C.1');
    });

    it('returns safe fallback object when file does not exist', async () => {
      const nonExistentPath = path.join(tempDir, 'non-existent', 'index.html');
      const hub = await discoverMilestones(nonExistentPath);

      expect(hub.filePath).toBe(nonExistentPath);
      expect(hub.title).toBe('');
      expect(hub.companions).toEqual([]);
      expect(hub.milestones).toEqual([]);
      expect(hub.childCatalogs).toEqual([]);
    });
  });
});
