import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {
  getBadgeClassForStatus,
  extractStatusFromDocument,
  extractTaskStatusFromCatalog,
  updateStatusBadge,
  updateCatalogTaskStatusBadge,
  mutateTaskDocumentBadgeOnDisk,
  mutateCatalogTaskBadgeOnDisk,
  defaultBadgeMutator,
  BadgeMutationError,
} from '../src/catalog/index.js';

describe('Badge Mutator Subsystem', () => {
  describe('getBadgeClassForStatus', () => {
    it('returns proper Window Tide CSS classes for task documents', () => {
      expect(getBadgeClassForStatus('Done')).toBe('badge badge--good');
      expect(getBadgeClassForStatus('Ready')).toBe('badge badge--good');
      expect(getBadgeClassForStatus('In progress')).toBe('badge badge--warn');
      expect(getBadgeClassForStatus('Needs clarification')).toBe('badge badge--warn');
      expect(getBadgeClassForStatus('In Review')).toBe('badge badge--slate');
      expect(getBadgeClassForStatus('QA')).toBe('badge badge--slate');
      expect(getBadgeClassForStatus('Open')).toBe('badge badge--slate');
      expect(getBadgeClassForStatus('Proposed')).toBe('badge badge--slate');
    });

    it('returns proper Window Tide CSS classes with tstatus for catalog task rows', () => {
      expect(getBadgeClassForStatus('Done', true)).toBe('badge badge--good tstatus');
      expect(getBadgeClassForStatus('Ready', true)).toBe('badge badge--good tstatus');
      expect(getBadgeClassForStatus('In progress', true)).toBe('badge badge--warn tstatus');
      expect(getBadgeClassForStatus('Needs clarification', true)).toBe('badge badge--warn tstatus');
      expect(getBadgeClassForStatus('In Review', true)).toBe('badge badge--slate tstatus');
      expect(getBadgeClassForStatus('QA', true)).toBe('badge badge--slate tstatus');
      expect(getBadgeClassForStatus('Open', true)).toBe('badge badge--slate tstatus');
      expect(getBadgeClassForStatus('Proposed', true)).toBe('badge badge--slate tstatus');
    });
  });

  describe('updateStatusBadge', () => {
    const sampleTaskHtml = `
  <header class="doc-header">
    <div class="eyebrow">Issue · Task</div>
    <h1>Sample Task Document</h1>
    <div class="meta-row">
      <span><b>ID</b> — #M2.2·3</span>
      <span><b>Status</b> <span class="badge badge--slate">Open</span></span>
      <span><b>Type</b> <span class="badge">chore</span></span>
      <span><b>Effort</b> — M</span>
      <span><b>Assignees</b> — Sandro Almeida</span>
      <span><b>Labels</b> — <code>task</code>, <code>m2</code></span>
    </div>
  </header>
  <main>
    <p>Some body content here</p>
  </main>
`;

    it('updates status badge to Ready with badge--good', () => {
      const updated = updateStatusBadge(sampleTaskHtml, 'Ready');
      expect(updated).toContain(
        '<span><b>Status</b> <span class="badge badge--good">Ready</span></span>',
      );
      // Verify adjacent badges are completely untouched
      expect(updated).toContain('<span><b>Type</b> <span class="badge">chore</span></span>');
      expect(updated).toContain('<span><b>Effort</b> — M</span>');
      expect(updated).toContain('<span><b>ID</b> — #M2.2·3</span>');
    });

    it('updates status badge to In progress with badge--warn', () => {
      const updated = updateStatusBadge(sampleTaskHtml, 'In progress');
      expect(updated).toContain(
        '<span><b>Status</b> <span class="badge badge--warn">In progress</span></span>',
      );
      expect(updated).toContain('<span><b>Type</b> <span class="badge">chore</span></span>');
    });

    it('updates status badge to Done with badge--good', () => {
      const updated = updateStatusBadge(sampleTaskHtml, 'Done');
      expect(updated).toContain(
        '<span><b>Status</b> <span class="badge badge--good">Done</span></span>',
      );
    });

    it('updates status badge to QA with badge--slate', () => {
      const updated = updateStatusBadge(sampleTaskHtml, 'QA');
      expect(updated).toContain(
        '<span><b>Status</b> <span class="badge badge--slate">QA</span></span>',
      );
    });

    it('updates status badge to In Review with badge--slate', () => {
      const updated = updateStatusBadge(sampleTaskHtml, 'In Review');
      expect(updated).toContain(
        '<span><b>Status</b> <span class="badge badge--slate">In Review</span></span>',
      );
    });

    it('preserves formatting with em-dash separator in Status line', () => {
      const htmlWithEmDash = `
      <span><b>Status</b> — <span class="badge badge--slate">Open</span></span>
      `;
      const updated = updateStatusBadge(htmlWithEmDash, 'Ready');
      expect(updated).toContain(
        '<span><b>Status</b> — <span class="badge badge--good">Ready</span></span>',
      );
    });

    it('throws BadgeMutationError when Status badge cannot be found', () => {
      const invalidHtml = '<div><h1>No Status Badge</h1></div>';
      expect(() => updateStatusBadge(invalidHtml, 'Ready')).toThrow(BadgeMutationError);
      try {
        updateStatusBadge(invalidHtml, 'Ready');
      } catch (err) {
        expect(err).toBeInstanceOf(BadgeMutationError);
        expect((err as BadgeMutationError).code).toBe('STATUS_BADGE_NOT_FOUND');
      }
    });

    it('throws BadgeMutationError on non-string content', () => {
      // @ts-expect-error Testing runtime invalid input
      expect(() => updateStatusBadge(null, 'Ready')).toThrow(BadgeMutationError);
    });
  });

  describe('extractStatusFromDocument', () => {
    it('extracts current status text', () => {
      const html = '<span><b>Status</b> <span class="badge badge--warn">In progress</span></span>';
      expect(extractStatusFromDocument(html)).toBe('In progress');
    });

    it('returns undefined if not found', () => {
      expect(extractStatusFromDocument('<div>no badge</div>')).toBeUndefined();
    });
  });

  describe('updateCatalogTaskStatusBadge', () => {
    const sampleCatalogHtml = `
      <ul class="tasks">
        <li><a class="task" href="task-1.html"><span class="tid">M2.2·1</span><span class="ttitle">Task One</span><span class="badge badge--good tstatus">Done</span><span class="ttype">task</span></a></li>
        <li><a class="task" href="task-2.html"><span class="tid">M2.2·2</span><span class="ttitle">Task Two</span><span class="badge badge--good tstatus">Done</span><span class="ttype">task</span></a></li>
        <li><a class="task" href="task-3.html"><span class="tid">M2.2·3</span><span class="ttitle">Task Three</span><span class="badge tstatus">Open</span><span class="ttype">task</span></a></li>
        <li><a class="task" href="task-4.html"><span class="tid">M2.2·4</span><span class="ttitle">Task Four</span><span class="badge tstatus">Open</span><span class="ttype">task</span></a></li>
      </ul>
`;

    it('updates specific task row status in catalog by task ID', () => {
      const updated = updateCatalogTaskStatusBadge(sampleCatalogHtml, 'M2.2·3', 'Ready');
      expect(updated).toContain(
        '<span class="tid">M2.2·3</span><span class="ttitle">Task Three</span><span class="badge badge--good tstatus">Ready</span><span class="ttype">task</span>',
      );
      // Ensure other tasks remain completely untouched
      expect(updated).toContain(
        '<span class="tid">M2.2·1</span><span class="ttitle">Task One</span><span class="badge badge--good tstatus">Done</span><span class="ttype">task</span>',
      );
      expect(updated).toContain(
        '<span class="tid">M2.2·4</span><span class="ttitle">Task Four</span><span class="badge tstatus">Open</span><span class="ttype">task</span>',
      );
    });

    it('handles task ID with leading hash symbol', () => {
      const updated = updateCatalogTaskStatusBadge(sampleCatalogHtml, '#M2.2·3', 'In progress');
      expect(updated).toContain(
        '<span class="tid">M2.2·3</span><span class="ttitle">Task Three</span><span class="badge badge--warn tstatus">In progress</span><span class="ttype">task</span>',
      );
    });

    it('throws BadgeMutationError when task ID is not found in catalog', () => {
      expect(() => updateCatalogTaskStatusBadge(sampleCatalogHtml, 'M99.9·9', 'Done')).toThrow(
        BadgeMutationError,
      );
      try {
        updateCatalogTaskStatusBadge(sampleCatalogHtml, 'M99.9·9', 'Done');
      } catch (err) {
        expect((err as BadgeMutationError).code).toBe('TASK_NOT_FOUND');
      }
    });

    it('throws BadgeMutationError for invalid task ID', () => {
      expect(() => updateCatalogTaskStatusBadge(sampleCatalogHtml, '', 'Done')).toThrow(
        BadgeMutationError,
      );
    });
  });

  describe('extractTaskStatusFromCatalog', () => {
    const sampleCatalogHtml = `
      <ul class="tasks">
        <li><a class="task" href="task-1.html"><span class="tid">M2.2·1</span><span class="ttitle">Task One</span><span class="badge badge--good tstatus">Done</span><span class="ttype">task</span></a></li>
        <li><a class="task" href="task-2.html"><span class="tid">M2.2·2</span><span class="ttitle">Task Two</span><span class="badge badge--warn tstatus">In progress</span><span class="ttype">task</span></a></li>
      </ul>
    `;

    it('extracts status for matching task ID', () => {
      expect(extractTaskStatusFromCatalog(sampleCatalogHtml, 'M2.2·1')).toBe('Done');
      expect(extractTaskStatusFromCatalog(sampleCatalogHtml, '#M2.2·2')).toBe('In progress');
    });

    it('returns undefined when task ID not found', () => {
      expect(extractTaskStatusFromCatalog(sampleCatalogHtml, 'M9.9·9')).toBeUndefined();
    });
  });

  describe('On-Disk Atomic Mutation', () => {
    let tempDir: string;

    beforeEach(async () => {
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-badge-mutator-test-'));
    });

    afterEach(async () => {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    });

    it('mutateTaskDocumentBadgeOnDisk updates file on disk atomically', async () => {
      const taskFile = path.join(tempDir, 'task-sample.html');
      const initialContent = `
        <div class="meta-row">
          <span><b>ID</b> — #M2.2·3</span>
          <span><b>Status</b> <span class="badge badge--slate">Open</span></span>
          <span><b>Type</b> <span class="badge">chore</span></span>
        </div>
      `;
      await fs.writeFile(taskFile, initialContent, 'utf-8');

      const result = await mutateTaskDocumentBadgeOnDisk(taskFile, 'Ready');
      expect(result.changed).toBe(true);
      expect(result.previousStatus).toBe('Open');
      expect(result.nextStatus).toBe('Ready');
      expect(result.bytesWritten).toBeGreaterThan(0);

      const diskContent = await fs.readFile(taskFile, 'utf-8');
      expect(diskContent).toContain(
        '<span><b>Status</b> <span class="badge badge--good">Ready</span></span>',
      );
      expect(diskContent).toContain('<span><b>Type</b> <span class="badge">chore</span></span>');

      // Verify no temporary files remain in directory
      const filesInDir = await fs.readdir(tempDir);
      expect(filesInDir.filter((f) => f.endsWith('.tmp'))).toHaveLength(0);
    });

    it('mutateTaskDocumentBadgeOnDisk returns changed: false when status already matches', async () => {
      const taskFile = path.join(tempDir, 'task-sample.html');
      const initialContent = `
        <div class="meta-row">
          <span><b>Status</b> <span class="badge badge--good">Ready</span></span>
        </div>
      `;
      await fs.writeFile(taskFile, initialContent, 'utf-8');

      const result = await mutateTaskDocumentBadgeOnDisk(taskFile, 'Ready');
      expect(result.changed).toBe(false);
      expect(result.bytesWritten).toBe(0);
      expect(result.previousStatus).toBe('Ready');
    });

    it('mutateTaskDocumentBadgeOnDisk throws FILE_NOT_FOUND for non-existent file', async () => {
      const nonExistent = path.join(tempDir, 'does-not-exist.html');
      await expect(mutateTaskDocumentBadgeOnDisk(nonExistent, 'Done')).rejects.toThrow(
        BadgeMutationError,
      );
      try {
        await mutateTaskDocumentBadgeOnDisk(nonExistent, 'Done');
      } catch (err) {
        expect((err as BadgeMutationError).code).toBe('FILE_NOT_FOUND');
      }
    });

    it('mutateCatalogTaskBadgeOnDisk updates catalog file on disk atomically', async () => {
      const catalogFile = path.join(tempDir, 'index.html');
      const catalogContent = `
        <ul class="tasks">
          <li><a class="task" href="task.html"><span class="tid">M2.2·3</span><span class="ttitle">Title</span><span class="badge tstatus">Open</span><span class="ttype">task</span></a></li>
        </ul>
      `;
      await fs.writeFile(catalogFile, catalogContent, 'utf-8');

      const result = await mutateCatalogTaskBadgeOnDisk(catalogFile, 'M2.2·3', 'In progress');
      expect(result.changed).toBe(true);
      expect(result.previousStatus).toBe('Open');
      expect(result.nextStatus).toBe('In progress');

      const diskContent = await fs.readFile(catalogFile, 'utf-8');
      expect(diskContent).toContain('<span class="badge badge--warn tstatus">In progress</span>');

      // Verify no temporary files remain in directory
      const filesInDir = await fs.readdir(tempDir);
      expect(filesInDir.filter((f) => f.endsWith('.tmp'))).toHaveLength(0);
    });

    it('cleans up temporary files when atomic write fails', async () => {
      const taskFile = path.join(tempDir, 'task-sample.html');
      const initialContent = `
        <div class="meta-row">
          <span><b>Status</b> <span class="badge badge--slate">Open</span></span>
        </div>
      `;
      await fs.writeFile(taskFile, initialContent, 'utf-8');

      // Spy on fs.rename to simulate a filesystem crash / failure
      const renameSpy = vi
        .spyOn(fs, 'rename')
        .mockRejectedValueOnce(new Error('Simulated disk error'));

      await expect(mutateTaskDocumentBadgeOnDisk(taskFile, 'Ready')).rejects.toThrow(
        BadgeMutationError,
      );

      // Verify temp file was cleaned up
      const filesInDir = await fs.readdir(tempDir);
      expect(filesInDir.filter((f) => f.endsWith('.tmp'))).toHaveLength(0);

      renameSpy.mockRestore();
    });
  });

  describe('defaultBadgeMutator singleton', () => {
    it('implements BadgeMutator interface and provides all required methods', () => {
      expect(typeof defaultBadgeMutator.updateStatusBadge).toBe('function');
      expect(typeof defaultBadgeMutator.updateCatalogTaskStatusBadge).toBe('function');
      expect(typeof defaultBadgeMutator.mutateTaskDocumentBadgeOnDisk).toBe('function');
      expect(typeof defaultBadgeMutator.mutateCatalogTaskBadgeOnDisk).toBe('function');
    });
  });
});
