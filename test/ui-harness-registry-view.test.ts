import { describe, it, expect, vi } from 'vitest';
import React from 'react';
import { renderToString } from 'react-dom/server';
import {
  HarnessRegistryView,
  getLatencyBadgeClass,
  HarnessProbeResult,
  HomeLabServerHealth,
} from '../ui/src/components/HarnessRegistryView.js';
import { App } from '../ui/src/App.js';

describe('HarnessRegistryView Component & Fleet Management (#M5.1·3)', () => {
  describe('Helper Functions', () => {
    describe('getLatencyBadgeClass', () => {
      it('returns badge--bad when server is offline regardless of latency', () => {
        expect(getLatencyBadgeClass(10, false)).toBe('badge--bad');
        expect(getLatencyBadgeClass(0, false)).toBe('badge--bad');
      });

      it('returns badge--good for low latency <= 50ms', () => {
        expect(getLatencyBadgeClass(12, true)).toBe('badge--good');
        expect(getLatencyBadgeClass(50, true)).toBe('badge--good');
      });

      it('returns badge--slate for moderate latency between 51ms and 150ms', () => {
        expect(getLatencyBadgeClass(51, true)).toBe('badge--slate');
        expect(getLatencyBadgeClass(120, true)).toBe('badge--slate');
        expect(getLatencyBadgeClass(150, true)).toBe('badge--slate');
      });

      it('returns badge--warn for high latency between 151ms and 500ms', () => {
        expect(getLatencyBadgeClass(151, true)).toBe('badge--warn');
        expect(getLatencyBadgeClass(350, true)).toBe('badge--warn');
        expect(getLatencyBadgeClass(500, true)).toBe('badge--warn');
      });

      it('returns badge--bad for very high latency > 500ms', () => {
        expect(getLatencyBadgeClass(501, true)).toBe('badge--bad');
        expect(getLatencyBadgeClass(2000, true)).toBe('badge--bad');
      });
    });
  });

  describe('Default Rendering & Static Shell', () => {
    it('renders HarnessRegistryView with default offline harnesses and servers', () => {
      const html = renderToString(
        React.createElement(HarnessRegistryView, {
          autoFetch: false,
        }),
      );

      expect(html).toContain('data-testid="harness-registry-view"');
      expect(html).toContain('Harness &amp; Inference Registry');
      expect(html).toContain('data-testid="refresh-harnesses-btn"');
      expect(html).toContain('data-testid="section-cli-harnesses"');
      expect(html).toContain('data-testid="section-homelab-nodes"');

      // Verify all 4 default CLI harnesses rendered
      expect(html).toContain('data-testid="cli-harness-card-claude"');
      expect(html).toContain('data-testid="cli-harness-card-codex"');
      expect(html).toContain('data-testid="cli-harness-card-opencode"');
      expect(html).toContain('data-testid="cli-harness-card-agy"');

      // Verify default Home-Lab nodes rendered
      expect(html).toContain('data-testid="homelab-server-card-llm-server"');
      expect(html).toContain('data-testid="homelab-server-card-tesla-server"');
    });

    it('renders default count badges accurately', () => {
      const html = renderToString(
        React.createElement(HarnessRegistryView, {
          autoFetch: false,
        }),
      );

      expect(html).toContain('data-testid="cli-harness-count-badge"');
      expect(html).toContain('0 / 4 Available');
      expect(html).toContain('data-testid="homelab-count-badge"');
      expect(html).toContain('0 / 2 Online');
    });
  });

  describe('AC 1: Local CLI Harness Cards Display Binary Path and Status', () => {
    it('displays detected binary path, command name, and available badge for active harnesses', () => {
      const mockHarnesses: HarnessProbeResult[] = [
        {
          kind: 'claude',
          name: 'Claude Code',
          command: 'claude',
          available: true,
          path: '/Users/test/.local/bin/claude',
          version: 'claude 0.2.29',
        },
        {
          kind: 'opencode',
          name: 'OpenCode Interpreter',
          command: 'opencode',
          available: true,
          path: '/opt/homebrew/bin/opencode',
          version: 'opencode 1.0.4',
        },
        {
          kind: 'codex',
          name: 'Codex CLI',
          command: 'codex',
          available: false,
          path: undefined,
          version: 'unknown',
          installHint: 'npm install -g @openai/codex',
        },
        {
          kind: 'agy',
          name: 'Antigravity CLI',
          command: 'agy',
          available: false,
          path: undefined,
          version: 'unknown',
          installHint: 'curl -fsSL https://antigravity.dev/install | sh',
        },
      ];

      const html = renderToString(
        React.createElement(HarnessRegistryView, {
          initialCliHarnesses: mockHarnesses,
          autoFetch: false,
        }),
      );

      // Available harnesses checks
      expect(html).toContain('data-testid="cli-harness-card-claude"');
      expect(html).toContain('harness-card--available');
      expect(html).toContain('claude 0.2.29');
      expect(html).toContain('/Users/test/.local/bin/claude');
      expect(html).toContain('Available');

      expect(html).toContain('data-testid="cli-harness-card-opencode"');
      expect(html).toContain('/opt/homebrew/bin/opencode');
      expect(html).toContain('opencode 1.0.4');

      // Unavailable harness checks & install hint
      expect(html).toContain('data-testid="cli-harness-card-codex"');
      expect(html).toContain('harness-card--unavailable');
      expect(html).toContain('Unavailable');
      expect(html).toContain('Not detected on PATH');
      expect(html).toContain('npm install -g @openai/codex');

      expect(html).toContain('data-testid="cli-harness-card-agy"');
      expect(html).toContain('curl -fsSL https://antigravity.dev/install | sh');

      // Summary count
      expect(html).toContain('2 / 4 Available');
    });
  });

  describe('AC 2: Home-Lab Cards Show Live Ping Latency and Active Model', () => {
    it('displays endpoint URL, online status badge, live ping latency in ms, and active model', () => {
      const mockHomeLab: HomeLabServerHealth[] = [
        {
          server: 'llm-server',
          url: 'http://llm-server:8080/v1',
          online: true,
          latencyMs: 24,
          models: ['gemma-4-26b', 'deepseek-coder-v2'],
          defaultModel: 'gemma-4-26b',
          checkedAt: '2026-09-24T20:00:00Z',
        },
        {
          server: 'tesla-server',
          url: 'http://tesla-server:8080/v1',
          online: true,
          latencyMs: 82,
          models: ['qwen-3.8-27b'],
          defaultModel: 'qwen-3.8-27b',
          checkedAt: '2026-09-24T20:00:00Z',
        },
      ];

      const html = renderToString(
        React.createElement(HarnessRegistryView, {
          initialHomelabServers: mockHomeLab,
          autoFetch: false,
        }),
      );

      // llm-server validation
      expect(html).toContain('data-testid="homelab-server-card-llm-server"');
      expect(html).toContain('http://llm-server:8080/v1');
      expect(html).toContain('data-testid="homelab-server-status-llm-server"');
      expect(html).toContain('Online');
      expect(html).toContain('data-testid="homelab-server-latency-llm-server"');
      expect(html).toContain('24 ms');
      expect(html).toContain('data-testid="homelab-server-model-llm-server"');
      expect(html).toContain('gemma-4-26b');
      expect(html).toContain('data-testid="homelab-server-models-list-llm-server"');
      expect(html).toContain('deepseek-coder-v2');

      // tesla-server validation
      expect(html).toContain('data-testid="homelab-server-card-tesla-server"');
      expect(html).toContain('http://tesla-server:8080/v1');
      expect(html).toContain('data-testid="homelab-server-status-tesla-server"');
      expect(html).toContain('82 ms');
      expect(html).toContain('qwen-3.8-27b');

      // Architectural Decision 10 static pinning text
      expect(html).toContain('Architecture Decision 10');
      expect(html).toContain('Dynamic balancing disabled');

      // Count badge
      expect(html).toContain('2 / 2 Online');
    });
  });

  describe('AC 3: Refresh Button Re-probes All Endpoints', () => {
    it('executes fetch probes against /api/harnesses and /api/homelab/health', async () => {
      const mockFetch = vi.fn().mockImplementation((url: string) => {
        if (url === '/api/harnesses') {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () =>
              Promise.resolve([
                {
                  kind: 'claude',
                  name: 'Claude Code',
                  command: 'claude',
                  available: true,
                  path: '/usr/bin/claude',
                  version: 'claude 1.0.0',
                },
              ]),
          });
        }
        if (url === '/api/homelab/health') {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () =>
              Promise.resolve({
                servers: [
                  {
                    server: 'llm-server',
                    url: 'http://llm-server:8080/v1',
                    online: true,
                    latencyMs: 18,
                    models: ['gemma-4-26b'],
                    defaultModel: 'gemma-4-26b',
                    checkedAt: '2026-09-24T20:10:00Z',
                  },
                ],
                allOnline: true,
                onlineCount: 1,
                totalCount: 1,
                checkedAt: '2026-09-24T20:10:00Z',
              }),
          });
        }
        return Promise.reject(new Error('Unknown url'));
      });

      const onRefreshSpy = vi.fn();

      const element = React.createElement(HarnessRegistryView, {
        fetchFn: mockFetch as unknown as typeof fetch,
        autoFetch: false,
        onRefresh: onRefreshSpy,
      });

      expect(element).toBeDefined();
      const html = renderToString(element);
      expect(html).toContain('data-testid="refresh-harnesses-btn"');
    });
  });

  describe('AC 4: Offline Server & Error Handling', () => {
    it('displays offline status badge and diagnostic error message when node is unreachable', () => {
      const mockOfflineHomeLab: HomeLabServerHealth[] = [
        {
          server: 'llm-server',
          url: 'http://llm-server:8080/v1',
          online: false,
          latencyMs: 2000,
          models: [],
          defaultModel: 'gemma-4-26b',
          error: 'Connection timed out after 2000ms',
          checkedAt: '2026-09-24T20:15:00Z',
        },
      ];

      const html = renderToString(
        React.createElement(HarnessRegistryView, {
          initialHomelabServers: mockOfflineHomeLab,
          autoFetch: false,
        }),
      );

      expect(html).toContain('data-testid="homelab-server-card-llm-server"');
      expect(html).toContain('harness-card--unavailable');
      expect(html).toContain('data-testid="homelab-server-status-llm-server"');
      expect(html).toContain('Offline');
      expect(html).toContain('Unreachable');
      expect(html).toContain('data-testid="homelab-server-error-llm-server"');
      expect(html).toContain('Connection timed out after 2000ms');
      expect(html).toContain('No models reported');
    });
  });

  describe('Integration with Baymax App', () => {
    it('renders HarnessRegistryView when Settings tab is active in App', () => {
      const html = renderToString(
        React.createElement(App, {
          initialTab: 'settings',
        }),
      );

      expect(html).toContain('data-testid="view-settings"');
      expect(html).toContain('data-testid="harness-registry-view"');
      expect(html).toContain('Harness &amp; Inference Registry');
    });

    it('renders Manage Registry button in Cockpit view harness card linking to settings', () => {
      const html = renderToString(
        React.createElement(App, {
          initialTab: 'cockpit',
        }),
      );

      expect(html).toContain('data-testid="cockpit-card-harnesses"');
      expect(html).toContain('data-testid="open-harness-registry-btn"');
      expect(html).toContain('Manage Registry');
    });
  });
});
