import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { applyClarification } from '../src/orchestrator/clarification.js';
import { DrainStateMachine } from '../src/orchestrator/stateMachine.js';

const reviewLoopHalt = `<html><body><div class="eyebrow">Issue · Task</div><h1>Task A1</h1>
<div class="meta-row"><span><b>ID</b> — #A1</span><span><b>Status</b> <span class="badge badge--warn">In progress</span></span></div>
<div class="callout callout--warn"><b>Needs human input</b><ul><li>Should retries back off?</li></ul></div>
<div class="callout callout--bad"><b>Review 2026-09-28 — confidence 70</b></div>
<h2>Summary</h2><p>Body</p></body></html>`;

describe('applyClarification on a review-loop "Needs human input" halt (#M6.2·3)', () => {
  it('renames the callout, writes the answer, keeps the status, and unblocks rework', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-clarify-'));
    try {
      const file = path.join(dir, 'A1.html');
      await fs.writeFile(file, reviewLoopHalt);
      const before = await new DrainStateMachine().evaluateFile(file);
      expect(before.action).toBe('halt');
      expect(before.action === 'halt' && before.reason).toBe('NEEDS_CLARIFICATION');

      const answered = applyClarification(reviewLoopHalt, ['Yes, exponential'], '2026-09-28');
      expect(answered).not.toContain('Needs human input');
      expect(answered).toContain('Human input provided 2026-09-28');
      expect(answered).toContain('<h2>Clarification</h2>');
      expect(answered).toContain('Yes, exponential');
      expect(answered).toMatch(/<b>Status<\/b> <span class="badge[^"]*">In progress</);

      await fs.writeFile(file, answered);
      const after = await new DrainStateMachine().evaluateFile(file);
      expect(after.action).toBe('dispatch');
      expect(after.action === 'dispatch' && after.phase).toBe('rework');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
