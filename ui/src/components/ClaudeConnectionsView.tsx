import React, { useCallback, useEffect, useState } from 'react';
import type { EditorCatalogHarness } from './PipelineEditor.js';

type Connection = NonNullable<EditorCatalogHarness['connections']>[number];

/** Owner-local profiles are configured outside HTTP; this panel only checks their availability. */
export function ClaudeConnectionsView({
  fetchFn = fetch,
  autoFetch = true,
}: {
  fetchFn?: typeof fetch;
  autoFetch?: boolean;
}): React.JSX.Element {
  const [connections, setConnections] = useState<Connection[]>([]);
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(false);
  const load = useCallback(
    async (refresh = false) => {
      setLoading(true);
      try {
        if (refresh) {
          const result = await fetchFn('/api/harnesses/models/refresh', { method: 'POST' });
          if (!result.ok) throw new Error('Model discovery failed');
        }
        const response = await fetchFn('/api/claude/connections');
        if (!response.ok) throw new Error('Claude connection metadata is unavailable');
        const body = (await response.json()) as { data: Connection[] };
        if (!Array.isArray(body.data)) throw new Error('Claude connection metadata is unavailable');
        setConnections(body.data);
        setError(undefined);
      } catch {
        setError('Claude connections could not be checked. Repair local profiles or retry.');
      } finally {
        setLoading(false);
      }
    },
    [fetchFn],
  );
  useEffect(() => {
    if (autoFetch) void load();
  }, [autoFetch, load]);
  return (
    <section
      className="harness-section"
      aria-label="Claude connections"
      data-testid="claude-connections"
    >
      <h3>Claude connections</h3>
      <p>
        Subscription login is the default. API connections use separate credentials and usage
        billing.
      </p>
      <button type="button" disabled={loading} onClick={() => void load(true)}>
        Refresh Claude model discovery
      </button>
      {error && <p role="status">{error}</p>}
      {connections.map((connection) => (
        <div key={connection.id} data-testid={`claude-connection-${connection.id}`}>
          <strong>{connection.name}</strong> ·{' '}
          {connection.billingMode === 'api' ? 'API billing' : 'subscription'} · {connection.status}
          {connection.error && <p>{connection.error}</p>}
          {connection.billingMode === 'api' && (
            <p>
              Workspace: {connection.workspaceId ?? 'key-scoped'} · estimated invocation budget $
              {connection.maxBudgetUsd} (can overshoot)
            </p>
          )}
          {connection.discovery && (
            <p>
              {connection.discovery.online
                ? 'Discovery online'
                : `Discovery unavailable: ${connection.discovery.error ?? 'retry later'}`}{' '}
              · checked {connection.discovery.checkedAt} · {connection.discovery.modelIds.length}{' '}
              models
            </p>
          )}
          {connection.lastSuccessfulAt && (
            <p>Last successful discovery: {connection.lastSuccessfulAt}</p>
          )}
          {connection.billingMode === 'api' && !connection.discovery && (
            <p>Model availability has not been checked for this configuration.</p>
          )}
        </div>
      ))}
    </section>
  );
}
