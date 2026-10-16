import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {
  parseTaskDocument,
  readTaskDocument,
  parseCatalogHub,
  mutateTaskDocumentBadgeOnDisk,
  mutateCatalogTaskBadgeOnDisk,
  updateStatusBadge,
  updateCatalogTaskStatusBadge,
  BadgeMutationError,
} from '../src/catalog/index.js';
import type { TaskStatus } from '../src/types/index.js';

describe('Task Document Parsing & Badge Mutation Lifecycle Integration', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-lifecycle-test-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  describe('Real Document Parsing & Validation', () => {
    it('parses real foundation task document accurately', async () => {
      const realTaskPath = path.resolve(
        'docs/tasks/m1/m1.0-project-skeleton-toolchain/task-initialize-project-dependencies.html',
      );
      const doc = await readTaskDocument(realTaskPath);

      expect(doc.filePath).toBe(realTaskPath);
      expect(doc.id).toBe('#M1.0·1');
      expect(doc.title).toBe('Initialize project dependencies and toolchain');
      expect(doc.kind).toBe('task');
      expect(doc.status).toBe('Done');
      expect(doc.type).toBe('chore');
      expect(doc.effort).toBe('S');
      expect(doc.assignees).toEqual(['Sandro Almeida']);
      expect(doc.labels).toEqual(['task', 'm1', 'foundation']);
      expect(doc.summary).toBeTruthy();
      expect(doc.companionLinks).toEqual([]);

      // Also verify task document with companion links
      const companionTaskPath = path.resolve(
        'docs/tasks/m2/m2.2-window-tide-catalog-task-parser/task-catalog-parser-milestone-discovery.html',
      );
      const companionDoc = await readTaskDocument(companionTaskPath);
      expect(companionDoc.id).toBe('#M2.2·1');
      expect(companionDoc.companionLinks.length).toBeGreaterThan(0);
      expect(companionDoc.companionLinks[0]).toContain(
        'task-catalog-parser-milestone-discovery-pr-writeup.html',
      );
    });

    it('parses real feature document with priority accurately', async () => {
      const realFeaturePath = path.resolve(
        'docs/tasks/m2/m2.3-task-inspection-native-html-server/feature-rest-endpoints-catalogs-and-tasks.html',
      );
      const doc = await readTaskDocument(realFeaturePath);

      expect(doc.filePath).toBe(realFeaturePath);
      expect(doc.id).toBe('#M2.3·3');
      expect(doc.title).toBe('REST endpoints for catalogs and tasks');
      expect(doc.kind).toBe('feature');
      expect(['Med', 'High']).toContain(doc.priority);
      expect(doc.labels).toContain('feature');
      expect(doc.labels).toContain('m2');
      expect(doc.summary).toBeTruthy();
    });

    it('parses synthetic bug report with severity and reproduction steps', () => {
      const bugHtml = `
<!doctype html>
<html lang="en">
<head><title>Bug — Terminal disconnect crash</title></head>
<body>
<main class="page">
  <header class="doc-header">
    <div class="eyebrow">Issue · Bug</div>
    <h1>Terminal disconnect crash</h1>
    <div class="meta-row">
      <span><b>ID</b> — #BUG-042</span>
      <span><b>Status</b> <span class="badge badge--warn">In progress</span></span>
      <span><b>Severity</b> — High</span>
      <span><b>Assignees</b> — Sandro Almeida</span>
      <span><b>Labels</b> — <code>bug</code>, <code>terminal</code></span>
      <span><b>Companions</b> — <code><a href="../pr-writeups/bug-042-pr-writeup.html">bug-042-pr-writeup.html</a></code></span>
    </div>
  </header>
  <h2>Summary</h2>
  <p>Unexpected socket closure in WebSocket terminal causes uncaught exception.</p>
  <h2>Steps to reproduce</h2>
  <ol>
    <li>Open active terminal session.</li>
    <li>Force kill WebSocket connection.</li>
  </ol>
</main>
</body>
</html>
      `;

      const doc = parseTaskDocument(bugHtml, 'docs/tasks/bug-042.html');
      expect(doc.id).toBe('#BUG-042');
      expect(doc.title).toBe('Terminal disconnect crash');
      expect(doc.kind).toBe('bug');
      expect(doc.status).toBe('In progress');
      expect(doc.severity).toBe('High');
      expect(doc.assignees).toEqual(['Sandro Almeida']);
      expect(doc.labels).toEqual(['bug', 'terminal']);
      expect(doc.companionLinks).toEqual(['../pr-writeups/bug-042-pr-writeup.html']);
      expect(doc.summary).toContain('Unexpected socket closure in WebSocket terminal');
    });
  });

  describe('Full Drain Pipeline Status Mutation Lifecycle', () => {
    it('progresses task document through complete lifecycle on disk with zero collateral modification', async () => {
      const taskFile = path.join(tempDir, 'task-lifecycle.html');

      // Initial state: Open
      const initialTemplate = `<!doctype html>
<html lang="en">
<head>
<title>Task — Lifecycle Test</title>
</head>
<body>
<main class="page">
  <header class="doc-header">
    <div class="eyebrow">Issue · Task</div>
    <h1>Lifecycle Test Task</h1>
    <div class="meta-row">
      <span><b>ID</b> — #M2.2·4</span>
      <span><b>Status</b> <span class="badge badge--slate">Open</span></span>
      <span><b>Type</b> <span class="badge">test</span></span>
      <span><b>Effort</b> — S</span>
      <span><b>Assignees</b> — Sandro Almeida</span>
      <span><b>Labels</b> — <code>task</code>, <code>m2</code>, <code>test</code></span>
      <span><b>Companions</b> — <code><a href="../pr-writeups/lifecycle-pr-writeup.html">lifecycle-pr-writeup.html</a></code></span>
    </div>
  </header>
  <h2>Summary</h2>
  <p>Validating complete round-trip lifecycle mutations without corruption.</p>
  <h2>Details</h2>
  <p>Detailed verification notes that must remain strictly untouched.</p>
  <ul class="checklist">
    <li><label><input type="checkbox" /> <span class="label-text">Criterion 1</span></label></li>
  </ul>
</main>
</body>
</html>`;

      await fs.writeFile(taskFile, initialTemplate, 'utf-8');

      const lifecycleSteps: { target: TaskStatus; expectedClass: string }[] = [
        { target: 'Ready', expectedClass: 'badge badge--good' },
        { target: 'In progress', expectedClass: 'badge badge--warn' },
        { target: 'Needs clarification', expectedClass: 'badge badge--warn' },
        { target: 'In progress', expectedClass: 'badge badge--warn' },
        { target: 'In Review', expectedClass: 'badge badge--slate' },
        { target: 'QA', expectedClass: 'badge badge--slate' },
        { target: 'Done', expectedClass: 'badge badge--good' },
        { target: 'Proposed', expectedClass: 'badge badge--slate' },
      ];

      let previousState = 'Open';

      for (const step of lifecycleSteps) {
        const mutationResult = await mutateTaskDocumentBadgeOnDisk(taskFile, step.target);

        // Verify mutation result metadata
        expect(mutationResult.changed).toBe(true);
        expect(mutationResult.previousStatus).toBe(previousState);
        expect(mutationResult.nextStatus).toBe(step.target);
        expect(mutationResult.bytesWritten).toBeGreaterThan(0);

        // Zero-cache read from disk
        const reReadDoc = await readTaskDocument(taskFile);
        expect(reReadDoc.status).toBe(step.target);
        expect(reReadDoc.id).toBe('#M2.2·4');
        expect(reReadDoc.title).toBe('Lifecycle Test Task');
        expect(reReadDoc.type).toBe('test');
        expect(reReadDoc.effort).toBe('S');
        expect(reReadDoc.assignees).toEqual(['Sandro Almeida']);
        expect(reReadDoc.labels).toEqual(['task', 'm2', 'test']);
        expect(reReadDoc.companionLinks).toEqual(['../pr-writeups/lifecycle-pr-writeup.html']);
        expect(reReadDoc.summary).toContain('Validating complete round-trip lifecycle mutations');

        // Verify exact badge class written to disk
        const rawContent = await fs.readFile(taskFile, 'utf-8');
        expect(rawContent).toContain(
          `<span><b>Status</b> <span class="${step.expectedClass}">${step.target}</span></span>`,
        );

        // Verify surrounding sections remained completely intact
        expect(rawContent).toContain('<span><b>Type</b> <span class="badge">test</span></span>');
        expect(rawContent).toContain('<span><b>Effort</b> — S</span>');
        expect(rawContent).toContain('<h2>Summary</h2>');
        expect(rawContent).toContain('<h2>Details</h2>');
        expect(rawContent).toContain(
          '<p>Detailed verification notes that must remain strictly untouched.</p>',
        );
        expect(rawContent).toContain(
          '<li><label><input type="checkbox" /> <span class="label-text">Criterion 1</span></label></li>',
        );

        // Idempotency / No-op check: mutating to the same status should not perform disk write
        const noopResult = await mutateTaskDocumentBadgeOnDisk(taskFile, step.target);
        expect(noopResult.changed).toBe(false);
        expect(noopResult.bytesWritten).toBe(0);
        expect(noopResult.nextStatus).toBe(step.target);

        previousState = step.target;
      }
    });
  });

  describe('Real Catalog Hub Parsing & Task Row Mutation', () => {
    it('mutates specific task row in real catalog hub while preserving all other milestones and tasks', async () => {
      // Frozen single-page hub from before the per-milestone split (see test/fixtures/catalog-hub).
      const realCatalogPath = path.join(
        import.meta.dirname,
        'fixtures',
        'catalog-hub',
        'pre-split-index.html',
      );
      const catalogContent = await fs.readFile(realCatalogPath, 'utf-8');

      const sandboxCatalogPath = path.join(tempDir, 'catalog-hub.html');
      await fs.writeFile(sandboxCatalogPath, catalogContent, 'utf-8');

      // Parse initial hub
      const initialHub = parseCatalogHub(catalogContent, sandboxCatalogPath);
      expect(initialHub.milestones.length).toBeGreaterThan(0);
      expect(initialHub.companions.length).toBeGreaterThan(0);

      // Verify M2.2.4 initial status in hub
      const m2Group = initialHub.milestones.flatMap((m) => m.groups).find((g) => g.id === 'm2.2');
      expect(m2Group).toBeDefined();

      const taskEntry = m2Group?.tasks.find((t) => t.id === 'M2.2·4');
      expect(taskEntry).toBeDefined();

      // Mutate M2.2.4 to In progress
      const result1 = await mutateCatalogTaskBadgeOnDisk(
        sandboxCatalogPath,
        'M2.2·4',
        'In progress',
      );
      expect(result1.changed).toBe(true);
      expect(result1.nextStatus).toBe('In progress');

      // Re-parse catalog hub from disk
      const mutatedContent1 = await fs.readFile(sandboxCatalogPath, 'utf-8');
      const reParsedHub1 = parseCatalogHub(mutatedContent1, sandboxCatalogPath);
      const mutatedM2_1 = reParsedHub1.milestones
        .flatMap((m) => m.groups)
        .find((g) => g.id === 'm2.2')
        ?.tasks.find((t) => t.id === 'M2.2·4');

      expect(mutatedM2_1?.status).toBe('In progress');

      // Verify that sibling tasks in M2.2 retained their exact status
      const siblingM2_1 = reParsedHub1.milestones
        .flatMap((m) => m.groups)
        .find((g) => g.id === 'm2.2')
        ?.tasks.find((t) => t.id === 'M2.2·1');
      expect(siblingM2_1?.status).toBe('Done');

      const siblingM2_2 = reParsedHub1.milestones
        .flatMap((m) => m.groups)
        .find((g) => g.id === 'm2.2')
        ?.tasks.find((t) => t.id === 'M2.2·2');
      expect(siblingM2_2?.status).toBe('Done');

      const siblingM2_3 = reParsedHub1.milestones
        .flatMap((m) => m.groups)
        .find((g) => g.id === 'm2.2')
        ?.tasks.find((t) => t.id === 'M2.2·3');
      expect(siblingM2_3?.status).toBe('Done');

      // Mutate M2.2.4 through to Done
      await mutateCatalogTaskBadgeOnDisk(sandboxCatalogPath, '#M2.2·4', 'In Review');
      await mutateCatalogTaskBadgeOnDisk(sandboxCatalogPath, 'M2.2·4', 'QA');
      const finalResult = await mutateCatalogTaskBadgeOnDisk(sandboxCatalogPath, 'M2.2·4', 'Done');
      expect(finalResult.changed).toBe(true);
      expect(finalResult.nextStatus).toBe('Done');

      const mutatedContentFinal = await fs.readFile(sandboxCatalogPath, 'utf-8');
      const reParsedHubFinal = parseCatalogHub(mutatedContentFinal, sandboxCatalogPath);
      const finalTask = reParsedHubFinal.milestones
        .flatMap((m) => m.groups)
        .find((g) => g.id === 'm2.2')
        ?.tasks.find((t) => t.id === 'M2.2·4');

      expect(finalTask?.status).toBe('Done');

      // Verify companion links in the catalog hub header remain intact
      expect(reParsedHubFinal.companions).toEqual(initialHub.companions);
    });
  });

  describe('Error Handling and Safety', () => {
    it('provides safe fallback on missing read and throws FILE_NOT_FOUND on mutation', async () => {
      const nonExistent = path.join(tempDir, 'does-not-exist.html');

      const fallbackDoc = await readTaskDocument(nonExistent);
      expect(fallbackDoc.id).toBe('');
      expect(fallbackDoc.status).toBe('Open');

      await expect(mutateTaskDocumentBadgeOnDisk(nonExistent, 'Done')).rejects.toThrow(
        BadgeMutationError,
      );
      await expect(mutateCatalogTaskBadgeOnDisk(nonExistent, 'M2.2·1', 'Done')).rejects.toThrow(
        BadgeMutationError,
      );
    });

    it('throws TASK_NOT_FOUND when task ID does not exist in catalog', () => {
      const catalog = '<ul class="tasks"><li><span class="tid">M1.0·1</span></li></ul>';
      expect(() => updateCatalogTaskStatusBadge(catalog, 'NON_EXISTENT_ID', 'Done')).toThrow(
        BadgeMutationError,
      );
    });

    it('throws STATUS_BADGE_NOT_FOUND when task document has no status badge', () => {
      const docHtml = '<header><h1>No Status</h1></header>';
      expect(() => updateStatusBadge(docHtml, 'Ready')).toThrow(BadgeMutationError);
    });
  });
});
