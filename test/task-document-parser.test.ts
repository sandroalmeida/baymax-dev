import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  defaultCatalogParser,
  findGitRoot,
  parseTaskDocument,
  readTaskDocument,
} from '../src/catalog/index.js';

describe('Window Tide Task Document Parser (M2.2·2)', () => {
  let tempDir: string;
  let repoRoot: string;

  beforeEach(async () => {
    repoRoot = await findGitRoot(process.cwd());
    const rawTemp = await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-task-parser-test-'));
    tempDir = await fs.realpath(rawTemp);
  });

  afterEach(async () => {
    try {
      await fs.rm(tempDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup error
    }
  });

  describe('Real Task Report Parsing', () => {
    it('accurately parses a real task document (M2.2·1)', async () => {
      const taskPath = path.join(
        repoRoot,
        'docs',
        'tasks',
        'm2',
        'm2.2-window-tide-catalog-task-parser',
        'task-catalog-parser-milestone-discovery.html',
      );
      const content = await fs.readFile(taskPath, 'utf-8');
      const doc = parseTaskDocument(content, taskPath);

      expect(doc.filePath).toBe(taskPath);
      expect(doc.id).toBe('#M2.2·1');
      expect(doc.title).toBe('Catalog parser milestone discovery');
      expect(doc.status).toBe('Done');
      expect(doc.kind).toBe('task');
      expect(doc.type).toBe('chore');
      expect(doc.effort).toBe('M');
      expect(doc.assignees).toEqual(['Sandro Almeida']);
      expect(doc.labels).toEqual(['task', 'm2']);
      expect(doc.summary).toContain('Deliver the catalog parser in src/catalog/parser.ts');
      expect(doc.companionLinks.length).toBeGreaterThan(0);
      expect(doc.companionLinks[0]).toContain(
        'task-catalog-parser-milestone-discovery-pr-writeup.html',
      );
    });
  });

  describe('Real Feature Report Parsing', () => {
    it('accurately parses a real feature request document (M2.3·3)', async () => {
      const featurePath = path.join(
        repoRoot,
        'docs',
        'tasks',
        'm2',
        'm2.3-task-inspection-native-html-server',
        'feature-rest-endpoints-catalogs-and-tasks.html',
      );
      const content = await fs.readFile(featurePath, 'utf-8');
      const doc = parseTaskDocument(content, featurePath);

      expect(doc.filePath).toBe(featurePath);
      expect(doc.id).toBe('#M2.3·3');
      expect(doc.title).toBe('REST endpoints for catalogs and tasks');
      expect(['Open', 'Ready', 'In progress', 'In Review', 'Done']).toContain(doc.status);
      expect(doc.kind).toBe('feature');
      expect(['Med', 'High']).toContain(doc.priority);
      expect(doc.assignees).toEqual(['Sandro Almeida']);
      expect(doc.labels).toContain('feature');
      expect(doc.labels).toContain('m2');
      expect(doc.summary).toContain('/api/projects/:id/catalogs');
    });
  });

  describe('Synthetic Bug Report Parsing', () => {
    it('accurately parses a bug report with severity and reproducibility', () => {
      const bugHtml = `
<!doctype html>
<html lang="en">
<head><title>Bug — Pipeline deadlock on worker timeout</title></head>
<body>
<main class="page">
  <header class="doc-header">
    <div class="eyebrow">Issue · Bug report</div>
    <h1>Pipeline deadlock on worker timeout</h1>
    <div class="meta-row">
      <span><b>ID</b> — #B-101</span>
      <span><b>Status</b> <span class="badge badge--bad">In progress</span></span>
      <span><b>Severity</b> <span class="badge badge--bad">SEV-2</span></span>
      <span><b>Assignees</b> — Alice Smith, Bob Jones</span>
      <span><b>Labels</b> — <code>bug</code>, <code>pipeline</code>, <code>concurrency</code></span>
      <span><b>Companions</b> — <code><a href="../architecture.html">architecture.html</a></code></span>
    </div>
  </header>
  <h2>Summary</h2>
  <p>Deadlock occurs when child process terminates abruptly without flushing IPC pipes.</p>
</main>
</body>
</html>
      `;

      const doc = parseTaskDocument(bugHtml, 'docs/tasks/bug-101.html');

      expect(doc.id).toBe('#B-101');
      expect(doc.title).toBe('Pipeline deadlock on worker timeout');
      expect(doc.kind).toBe('bug');
      expect(doc.status).toBe('In progress');
      expect(doc.severity).toBe('SEV-2');
      expect(doc.assignees).toEqual(['Alice Smith', 'Bob Jones']);
      expect(doc.labels).toEqual(['bug', 'pipeline', 'concurrency']);
      expect(doc.companionLinks).toEqual(['../architecture.html']);
      expect(doc.summary).toContain('Deadlock occurs when child process terminates abruptly');
    });
  });

  describe('Status Badge Variations & Template Fallbacks', () => {
    it('parses all Window Tide status values properly', () => {
      const statuses = [
        'Open',
        'Ready',
        'In progress',
        'In Review',
        'QA',
        'Done',
        'Needs clarification',
        'Proposed',
      ];

      for (const st of statuses) {
        const html = `
          <div class="meta-row">
            <span><b>Status</b> <span class="badge">${st}</span></span>
          </div>
        `;
        const doc = parseTaskDocument(html);
        expect(doc.status).toBe(st);
      }
    });

    it('falls back to filename when eyebrow is missing', () => {
      const taskDoc = parseTaskDocument('<h1>Title</h1>', 'docs/tasks/task-foo.html');
      expect(taskDoc.kind).toBe('task');

      const featDoc = parseTaskDocument('<h1>Title</h1>', 'docs/tasks/feature-bar.html');
      expect(featDoc.kind).toBe('feature');

      const bugDoc = parseTaskDocument('<h1>Title</h1>', 'docs/tasks/bug-baz.html');
      expect(bugDoc.kind).toBe('bug');
    });

    it('handles empty, null, or malformed HTML gracefully without throwing', () => {
      const emptyDoc = parseTaskDocument('', '/path/to/task.html');
      expect(emptyDoc.filePath).toBe('/path/to/task.html');
      expect(emptyDoc.id).toBe('');
      expect(emptyDoc.title).toBe('');
      expect(emptyDoc.status).toBe('Open');
      expect(emptyDoc.kind).toBe('task');
      expect(emptyDoc.assignees).toEqual([]);
      expect(emptyDoc.labels).toEqual([]);
      expect(emptyDoc.companionLinks).toEqual([]);

      // @ts-expect-error test runtime robustness against invalid argument
      const nullDoc = parseTaskDocument(null, '/path/null.html');
      expect(nullDoc.id).toBe('');
      expect(nullDoc.status).toBe('Open');
    });
  });

  describe('Filesystem Task Document Reading (readTaskDocument)', () => {
    it('reads and parses task document from disk without caching', async () => {
      const testFile = path.join(tempDir, 'dynamic-task.html');
      await fs.writeFile(
        testFile,
        `
        <div class="eyebrow">Issue · Task</div>
        <h1>Dynamic Task</h1>
        <div class="meta-row">
          <span><b>ID</b> — #DYN-1</span>
          <span><b>Status</b> <span class="badge">Ready</span></span>
          <span><b>Effort</b> — S</span>
        </div>
        `,
        'utf-8',
      );

      const firstRead = await readTaskDocument(testFile);
      expect(firstRead.id).toBe('#DYN-1');
      expect(firstRead.status).toBe('Ready');
      expect(firstRead.effort).toBe('S');

      // Mutate file on disk to verify zero in-memory caching
      await fs.writeFile(
        testFile,
        `
        <div class="eyebrow">Issue · Task</div>
        <h1>Dynamic Task Mutated</h1>
        <div class="meta-row">
          <span><b>ID</b> — #DYN-1</span>
          <span><b>Status</b> <span class="badge">In progress</span></span>
          <span><b>Effort</b> — L</span>
        </div>
        `,
        'utf-8',
      );

      const secondRead = await readTaskDocument(testFile);
      expect(secondRead.title).toBe('Dynamic Task Mutated');
      expect(secondRead.status).toBe('In progress');
      expect(secondRead.effort).toBe('L');
    });

    it('returns safe fallback object when file does not exist', async () => {
      const nonExistent = path.join(tempDir, 'does-not-exist.html');
      const doc = await readTaskDocument(nonExistent);

      expect(doc.filePath).toBe(nonExistent);
      expect(doc.id).toBe('');
      expect(doc.title).toBe('');
      expect(doc.status).toBe('Open');
      expect(doc.kind).toBe('task');
      expect(doc.assignees).toEqual([]);
      expect(doc.labels).toEqual([]);
    });
  });

  describe('CatalogParser Interface Implementation (defaultCatalogParser)', () => {
    it('provides unified parseTaskDocument and parseCatalogHub methods', () => {
      expect(typeof defaultCatalogParser.parseTaskDocument).toBe('function');
      expect(typeof defaultCatalogParser.parseCatalogHub).toBe('function');

      const parsedDoc = defaultCatalogParser.parseTaskDocument('<h1>Test</h1>');
      expect(parsedDoc.title).toBe('Test');
    });
  });
});
