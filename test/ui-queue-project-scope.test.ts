import { describe, expect, it, vi } from 'vitest';
import { runProjectScoped } from '../ui/src/queueProjectScope.js';

describe('project-scoped queue edits', () => {
  it('ignores a delayed edit result after the selected project changes', async () => {
    let activeProject = 'first';
    let resolveRequest!: (value: string) => void;
    const request = new Promise<string>((resolve) => {
      resolveRequest = resolve;
    });
    const onSuccess = vi.fn();
    const onFailure = vi.fn();
    const pending = runProjectScoped(
      'first',
      () => activeProject,
      () => request,
      onSuccess,
      onFailure,
    );
    activeProject = 'second';
    resolveRequest('first project queue');
    await pending;
    expect(onSuccess).not.toHaveBeenCalled();
    expect(onFailure).not.toHaveBeenCalled();
  });

  it('ignores a delayed failure after the selected project changes', async () => {
    let activeProject = 'first';
    let rejectRequest!: (error: Error) => void;
    const request = new Promise<string>((_resolve, reject) => {
      rejectRequest = reject;
    });
    const onSuccess = vi.fn();
    const onFailure = vi.fn();
    const pending = runProjectScoped(
      'first',
      () => activeProject,
      () => request,
      onSuccess,
      onFailure,
    );
    activeProject = 'second';
    rejectRequest(new Error('old project failed'));
    await pending;
    expect(onSuccess).not.toHaveBeenCalled();
    expect(onFailure).not.toHaveBeenCalled();
  });

  it('applies a response while its project remains selected', async () => {
    const onSuccess = vi.fn();
    const onFailure = vi.fn();
    await runProjectScoped(
      'first',
      () => 'first',
      async () => 'saved',
      onSuccess,
      onFailure,
    );
    expect(onSuccess).toHaveBeenCalledWith('saved');
    expect(onFailure).not.toHaveBeenCalled();
  });
});
