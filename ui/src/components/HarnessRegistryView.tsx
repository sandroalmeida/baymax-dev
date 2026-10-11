import { ClaudeConnectionsView } from './ClaudeConnectionsView.js';
import { HomeLabServerEditor } from './HomeLabServerEditor.js';
import React, { useState, useEffect, useCallback } from 'react';

export type HarnessKind = 'claude' | 'codex' | 'opencode' | 'agy';

export interface HarnessProbeResult {
  kind: HarnessKind;
  name: string;
  command: string;
  available: boolean;
  path?: string;
  version?: string;
  installHint?: string;
}

export interface HomeLabServerHealth {
  server: string;
  name?: string;
  lastSuccessfulAt?: string;
  url: string;
  online: boolean;
  latencyMs: number;
  models: string[];
  defaultModel: string;
  error?: string;
  checkedAt: string;
}

export interface HomeLabProbeSummary {
  servers: HomeLabServerHealth[];
  allOnline: boolean;
  onlineCount: number;
  totalCount: number;
  checkedAt: string;
}

export interface HarnessRegistryViewProps {
  initialCliHarnesses?: HarnessProbeResult[];
  initialHomelabServers?: HomeLabServerHealth[];
  autoFetch?: boolean;
  fetchFn?: typeof fetch;
  onRefresh?: () => Promise<void> | void;
  className?: string;
}

export function getLatencyBadgeClass(latencyMs: number, online: boolean): string {
  if (!online) return 'badge--bad';
  if (latencyMs <= 50) return 'badge--good';
  if (latencyMs <= 150) return 'badge--slate';
  if (latencyMs <= 500) return 'badge--warn';
  return 'badge--bad';
}

export function HarnessRegistryView({
  initialCliHarnesses,
  initialHomelabServers,
  autoFetch = true,
  fetchFn,
  onRefresh,
  className = '',
}: HarnessRegistryViewProps): React.JSX.Element {
  const [cliHarnesses, setCliHarnesses] = useState<HarnessProbeResult[]>(initialCliHarnesses ?? []);
  const [homelabServers, setHomelabServers] = useState<HomeLabServerHealth[]>(
    initialHomelabServers ?? [],
  );
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [lastProbedAt, setLastProbedAt] = useState<string | null>(null);

  const resolveFetch = useCallback(() => {
    if (fetchFn) return fetchFn;
    if (typeof window !== 'undefined' && typeof window.fetch === 'function') {
      return window.fetch.bind(window);
    }
    return null;
  }, [fetchFn]);

  const probeAllEndpoints = useCallback(async () => {
    const fetcher = resolveFetch();
    if (!fetcher) return;

    setIsLoading(true);
    setErrorMessage(null);

    try {
      const [harnessesRes, homelabRes] = await Promise.allSettled([
        fetcher('/api/harnesses'),
        fetcher('/api/homelab/health'),
      ]);

      let hadError = false;

      // Handle CLI harnesses probe
      if (harnessesRes.status === 'fulfilled' && harnessesRes.value.ok) {
        try {
          const harnessData = (await harnessesRes.value.json()) as HarnessProbeResult[];
          if (Array.isArray(harnessData)) {
            setCliHarnesses(harnessData);
          }
        } catch {
          hadError = true;
        }
      } else {
        hadError = true;
      }

      // Handle Home-Lab health probe
      if (homelabRes.status === 'fulfilled' && homelabRes.value.ok) {
        try {
          const homelabData = (await homelabRes.value.json()) as
            HomeLabProbeSummary | HomeLabServerHealth[];
          if (Array.isArray(homelabData)) {
            setHomelabServers(homelabData);
          } else if (homelabData && Array.isArray(homelabData.servers)) {
            setHomelabServers(homelabData.servers);
          }
        } catch {
          hadError = true;
        }
      } else {
        hadError = true;
      }

      setLastProbedAt(new Date().toISOString());

      if (hadError) {
        setErrorMessage('One or more probe endpoints returned non-200 or unparseable telemetry.');
      }

      if (onRefresh) {
        await onRefresh();
      }
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : 'Network error occurred while probing endpoints.',
      );
    } finally {
      setIsLoading(false);
    }
  }, [resolveFetch, onRefresh]);

  useEffect(() => {
    // Only auto-fetch if explicitly enabled and we are running in browser context
    if (autoFetch && !initialCliHarnesses && !initialHomelabServers) {
      void probeAllEndpoints();
    }
  }, [autoFetch, initialCliHarnesses, initialHomelabServers, probeAllEndpoints]);

  const handleRefreshClick = () => {
    void probeAllEndpoints();
  };

  const totalHarnessesCount = cliHarnesses.length;
  const availableCliCount = cliHarnesses.filter((h) => h.available).length;
  const totalHomeLabCount = homelabServers.length;
  const onlineHomeLabCount = homelabServers.filter((s) => s.online).length;

  return (
    <div
      className={`harness-registry-view ${className}`.trim()}
      data-testid="harness-registry-view"
    >
      <div className="harness-registry-header">
        <div>
          <h2 className="harness-registry-title">Harness &amp; Inference Registry</h2>
          <p className="harness-registry-subtitle">
            Supervised local CLI agent binaries and remote Tailscale home-lab inference endpoints.
          </p>
        </div>

        <div className="harness-registry-controls">
          {lastProbedAt && (
            <span
              className="harness-last-probed"
              data-testid="last-probed-indicator"
              title={lastProbedAt}
            >
              Last probed:{' '}
              {new Date(lastProbedAt).toLocaleTimeString([], {
                hour: '2-digit',
                minute: '2-digit',
                second: '2-digit',
              })}
            </span>
          )}

          <button
            type="button"
            className="baymax-btn baymax-btn--primary"
            onClick={handleRefreshClick}
            disabled={isLoading}
            data-testid="refresh-harnesses-btn"
            aria-label="Refresh harness and home-lab health probes"
          >
            {isLoading ? (
              <>
                <span className="spinner-inline" aria-hidden="true" /> Probing...
              </>
            ) : (
              'Refresh Probes'
            )}
          </button>
        </div>
      </div>

      {errorMessage && (
        <div
          className="harness-error-banner"
          data-testid="harness-registry-error-banner"
          role="alert"
        >
          <span className="harness-error-icon" aria-hidden="true">
            ⚠️
          </span>
          <span>{errorMessage}</span>
        </div>
      )}

      <ClaudeConnectionsView fetchFn={fetchFn} autoFetch={autoFetch} />
      {/* Section 1: Local CLI Agent Harnesses */}
      <section
        className="harness-section"
        aria-labelledby="section-cli-harnesses"
        data-testid="section-cli-harnesses"
      >
        <div className="harness-section-header">
          <div className="harness-section-heading">
            <h3 id="section-cli-harnesses">Local CLI Agent Harnesses</h3>
            <span className="badge badge--slate" data-testid="cli-harness-count-badge">
              {`${availableCliCount} / ${totalHarnessesCount} Available`}
            </span>
          </div>
          <p className="harness-section-desc">
            Autonomous CLI processes spawned in headless execution mode for Refinement,
            Implementation, and Review phases.
          </p>
        </div>

        <div className="harness-cards-grid" data-testid="cli-harness-grid">
          {cliHarnesses.length === 0 && (
            <p className="harness-empty-state" data-testid="cli-harness-empty">
              {isLoading
                ? 'Probing local CLI harnesses…'
                : errorMessage
                  ? 'Harness probe unavailable.'
                  : 'No harness probe results yet.'}
            </p>
          )}
          {cliHarnesses.map((harness) => {
            const isAvail = harness.available;
            return (
              <div
                key={harness.kind}
                className={`harness-card ${isAvail ? 'harness-card--available' : 'harness-card--unavailable'}`}
                data-testid={`cli-harness-card-${harness.kind}`}
              >
                <div className="harness-card-top">
                  <div className="harness-card-title-group">
                    <h4 className="harness-card-title">{harness.name}</h4>
                    <span className="harness-card-command">
                      <code>{harness.command}</code>
                    </span>
                  </div>
                  <span
                    className={`badge ${isAvail ? 'badge--good' : 'badge--bad'}`}
                    data-testid={`cli-harness-status-${harness.kind}`}
                  >
                    {isAvail ? 'Available' : 'Unavailable'}
                  </span>
                </div>

                <div className="harness-card-body">
                  <div className="harness-card-field">
                    <span className="harness-card-label">Binary Path</span>
                    <span
                      className="harness-card-value harness-card-value--path"
                      data-testid={`cli-harness-path-${harness.kind}`}
                    >
                      {harness.path ? (
                        <code>{harness.path}</code>
                      ) : (
                        <span className="text-muted">Not detected on PATH</span>
                      )}
                    </span>
                  </div>

                  <div className="harness-card-field">
                    <span className="harness-card-label">Detected Version</span>
                    <span
                      className="harness-card-value"
                      data-testid={`cli-harness-version-${harness.kind}`}
                    >
                      {harness.version && harness.version !== 'unknown' ? (
                        <code>{harness.version}</code>
                      ) : (
                        <span className="text-muted">—</span>
                      )}
                    </span>
                  </div>

                  {!isAvail && harness.installHint && (
                    <div
                      className="harness-install-hint"
                      data-testid={`cli-harness-hint-${harness.kind}`}
                    >
                      <span className="harness-hint-label">Install hint:</span>
                      <code>{harness.installHint}</code>
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* Section 2: Remote Home-Lab Inference Nodes (Tailscale) */}
      <section
        className="harness-section"
        aria-labelledby="section-homelab-nodes"
        data-testid="section-homelab-nodes"
      >
        <div className="harness-section-header">
          <div className="harness-section-heading">
            <h3 id="section-homelab-nodes">Home-Lab Inference Nodes (Tailscale)</h3>
            <span className="badge badge--slate" data-testid="homelab-count-badge">
              {`${onlineHomeLabCount} / ${totalHomeLabCount} Online`}
            </span>
          </div>
          <p className="harness-section-desc">
            Registered OpenAI-compatible endpoints. Discovery reports advertised model availability;
            server and model routing stays explicit, with no pooling or automatic replacement.
          </p>
        </div>

        {resolveFetch() && (
          <HomeLabServerEditor
            servers={homelabServers}
            fetchFn={resolveFetch()!}
            onSaved={probeAllEndpoints}
          />
        )}
        <div className="harness-cards-grid" data-testid="homelab-server-grid">
          {homelabServers.length === 0 && (
            <p className="harness-empty-state" data-testid="homelab-empty">
              {isLoading
                ? 'Probing home-lab servers…'
                : errorMessage
                  ? 'Home-lab health unavailable.'
                  : 'No home-lab servers reported.'}
            </p>
          )}
          {homelabServers.map((server) => {
            const isOnline = server.online;
            const latencyBadgeClass = getLatencyBadgeClass(server.latencyMs, isOnline);

            return (
              <div
                key={server.server}
                className={`harness-card ${isOnline ? 'harness-card--available' : 'harness-card--unavailable'}`}
                data-testid={`homelab-server-card-${server.server}`}
              >
                <div className="harness-card-top">
                  <div className="harness-card-title-group">
                    <h4 className="harness-card-title">{server.name ?? server.server}</h4>
                    <span className="harness-card-command">
                      <code>{server.url}</code>
                    </span>
                  </div>
                  <span
                    className={`badge ${isOnline ? 'badge--good' : 'badge--bad'}`}
                    data-testid={`homelab-server-status-${server.server}`}
                  >
                    {isOnline ? 'Online' : 'Offline'}
                  </span>
                </div>

                <div className="harness-card-body">
                  <div className="harness-card-field">
                    <span className="harness-card-label">Ping Latency</span>
                    <span
                      className="harness-card-value"
                      data-testid={`homelab-server-latency-${server.server}`}
                    >
                      {isOnline ? (
                        <span className={`badge ${latencyBadgeClass}`}>
                          {`${server.latencyMs} ms`}
                        </span>
                      ) : (
                        <span className="badge badge--bad">Unreachable</span>
                      )}
                    </span>
                  </div>

                  <div className="harness-card-field">
                    <span className="harness-card-label">Loaded state</span>
                    <span
                      className="harness-card-value"
                      data-testid={`homelab-server-model-${server.server}`}
                    >
                      <span>Unknown — advertisement does not prove loaded state</span>
                    </span>
                  </div>

                  <p data-testid={`homelab-server-freshness-${server.server}`}>
                    Last successful discovery: {server.lastSuccessfulAt ?? 'never'}
                    {!server.online && server.models.length > 0
                      ? ' · last known advertisement; server unavailable'
                      : ''}
                  </p>
                  <div className="harness-card-field">
                    <span className="harness-card-label">Advertised Models</span>
                    <div
                      className="harness-models-list"
                      data-testid={`homelab-server-models-list-${server.server}`}
                    >
                      {server.models && server.models.length > 0 ? (
                        server.models.map((model) => (
                          <span key={model} className="badge badge--dark harness-model-pill">
                            {model}
                          </span>
                        ))
                      ) : (
                        <span className="text-muted">No models reported</span>
                      )}
                    </div>
                  </div>

                  {server.error && (
                    <div
                      className="harness-card-error"
                      data-testid={`homelab-server-error-${server.server}`}
                    >
                      <span className="harness-error-title">Diagnostic:</span>
                      <span className="harness-error-desc">{server.error}</span>
                    </div>
                  )}

                  <div className="harness-card-footnote">
                    <small className="text-muted">
                      Explicit inference endpoint over Tailscale · Zero API token costs
                    </small>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </section>
    </div>
  );
}

export default HarnessRegistryView;
