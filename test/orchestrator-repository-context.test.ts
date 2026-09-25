import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { requireRepositoryDirectory } from '../src/orchestrator/repository.js';
import { runRefinementPhase } from '../src/orchestrator/phases/refine.js';
import { runImplementationPhase } from '../src/orchestrator/phases/implement.js';
import { runReviewPhase } from '../src/orchestrator/phases/review.js';
import { runReworkPhase } from '../src/orchestrator/phases/rework.js';
import { runFinalizeVerification } from '../src/orchestrator/phases/finalize.js';
import { executeAtomicCommitAndPush } from '../src/orchestrator/gitCommit.js';
import { mutatePostPushDone } from '../src/orchestrator/doneMutator.js';

describe('explicit repository context', () => {
  it('accepts only absolute repository paths', () => {
    expect(() => requireRepositoryDirectory()).toThrow('configured absolute repository path');
    expect(() => requireRepositoryDirectory('./target')).toThrow(
      'configured absolute repository path',
    );
    expect(requireRepositoryDirectory('/tmp/../tmp/target')).toBe(path.resolve('/tmp/target'));
  });

  it('never runs a task phase from the daemon working directory', async () => {
    const taskFilePath = 'docs/tasks/task-example.html';
    await expect(runRefinementPhase({ taskFilePath, workingDirectory: '' })).rejects.toThrow(
      'configured absolute repository path',
    );
    await expect(runImplementationPhase({ taskFilePath, workingDirectory: '' })).rejects.toThrow(
      'configured absolute repository path',
    );
    await expect(runReviewPhase({ taskFilePath, workingDirectory: '' })).rejects.toThrow(
      'configured absolute repository path',
    );
    await expect(runReworkPhase({ taskFilePath, workingDirectory: '' })).rejects.toThrow(
      'configured absolute repository path',
    );
    await expect(runFinalizeVerification({ taskFilePath })).rejects.toThrow(
      'configured absolute repository path',
    );
  });

  it('halts commit and done mutations without a repository path', async () => {
    const commit = await executeAtomicCommitAndPush({ dryRun: true });
    expect(commit.success).toBe(false);
    expect(commit.message).toContain('configured absolute repository path');

    const done = await mutatePostPushDone({ taskFilePath: 'docs/tasks/task-example.html' });
    expect(done.success).toBe(false);
    expect(done.message).toContain('configured absolute repository path');
  });
});
