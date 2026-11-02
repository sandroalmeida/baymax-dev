import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { OPERATOR_NOTE_LABEL } from '../src/orchestrator/phases/operatorNote.js';
import { REFERENCE_REPOSITORIES_LABEL } from '../src/orchestrator/phases/referenceRepositories.js';
import { runReviewPhase } from '../src/orchestrator/phases/review.js';
import {
  UNATTENDED_RUN_LABEL,
  withUnattendedRun,
} from '../src/orchestrator/phases/unattendedRun.js';
import type { HarnessAdapter } from '../src/supervisor/types.js';

describe('what a review is told about running unattended', () => {
  let directory: string;

  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-unattended-'));
  });
  afterEach(() => fs.rm(directory, { recursive: true, force: true }));

  const promptOf = async (options: {
    operatorNote?: string;
    referenceRepositories?: string[];
  }): Promise<string> => {
    const taskFilePath = path.join(directory, 'task.html');
    await fs.writeFile(
      taskFilePath,
      '<main><span><b>Status</b> <span class="badge">In Review</span></span></main>',
    );
    let sent = '';
    const adapter: HarnessAdapter = {
      kind: 'codex',
      name: 'test harness',
      async execute(prompt) {
        sent = prompt;
        return { exitCode: 0, stdout: '', stderr: '', durationMs: 1 };
      },
    };
    await runReviewPhase({ taskFilePath, workingDirectory: directory, adapter, ...options });
    return sent;
  };

  it('rules out what needs an approval, because the skill text cannot be relied on to', () => {
    const rules = withUnattendedRun('/review-report a.html');
    expect(rules).toContain(UNATTENDED_RUN_LABEL);
    expect(rules).toContain('Computer Use, an in-app browser, a permission dialog');
    expect(rules).toContain('do not ask the owner to enable or approve one');
  });

  it('gives a browser check one headless attempt, and calls a failed launch an environment limit', () => {
    const rules = withUnattendedRun('/review-report a.html');
    expect(rules).toContain('use a headless browser from a shell command');
    expect(rules).toContain('Make one attempt');
    expect(rules).toContain('a browser that dies before it loads a page is an environment limit');
  });

  it('asks for the other checks first, and for the limit as a report rather than a question', () => {
    const rules = withUnattendedRun('/review-report a.html');
    expect(rules).toContain('Run every other check first');
    expect(rules).toContain('verification "could-not-run" and "questions" empty');
  });

  it('lets the owner waive a named check, so that the rest is still scored', () => {
    const rules = withUnattendedRun('/review-report a.html');
    expect(rules).toContain('The owner may waive a check by name');
    expect(rules).toContain('score the rest');
    expect(rules).toContain('Verification stays "could-not-run" and the outcome is "completed"');
  });

  it('reaches every review, after the operator note the waiver may be in and before the references', async () => {
    const prompt = await promptOf({
      operatorNote: 'I waive the browser check.',
      referenceRepositories: ['/repos/reference'],
    });
    expect(prompt.split('\n')[0]).toMatch(/^\/review-report /);
    expect(prompt.indexOf(OPERATOR_NOTE_LABEL)).toBeLessThan(prompt.indexOf(UNATTENDED_RUN_LABEL));
    expect(prompt.indexOf(UNATTENDED_RUN_LABEL)).toBeLessThan(
      prompt.indexOf(REFERENCE_REPOSITORIES_LABEL),
    );
  });

  it('is sent with no note too', async () => {
    expect(await promptOf({})).toContain(UNATTENDED_RUN_LABEL);
  });
});
