// @vitest-environment happy-dom
import React from 'react';
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReviewHistoryDrawer } from '../ui/src/components/ReviewHistoryDrawer.js';

describe('Review history requests name their project (M10.2·1)', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  const stubFetch = () => {
    const fetchMock = vi.fn(
      async (_url: string) =>
        new Response(JSON.stringify({ data: { history: null } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  };

  it("asks for the history of the task in the drawer's project", async () => {
    const fetchMock = stubFetch();
    render(<ReviewHistoryDrawer isOpen onClose={() => {}} taskId="M1.1·1" projectId="p-4" />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/tasks/M1.1%C2%B71/history?projectId=p-4');
  });

  it('asks for nothing without a project, rather than the active one', async () => {
    const fetchMock = stubFetch();
    render(<ReviewHistoryDrawer isOpen onClose={() => {}} taskId="M1.1·1" />);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
