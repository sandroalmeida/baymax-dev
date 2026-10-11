import { describe, expect, it } from 'vitest';
import { resolveHarnessAdapter } from '../src/orchestrator/phases/refine.js';
import { ProcessSupervisor } from '../src/supervisor/supervisor.js';

describe('resolveHarnessAdapter supervisor handoff (#M6.2·3)', () => {
  it.each(['claude', 'claude-code', 'codex', 'opencode', 'homelab', 'agy'])(
    'builds the %s adapter on the supervisor it is given',
    (harness) => {
      const supervisor = new ProcessSupervisor({ autoCleanupOnExit: false });
      const adapter = resolveHarnessAdapter(
        {
          harness,
          model: harness === 'homelab' ? 'gemma-4-26b' : 'm',
          ...(harness === 'homelab' ? { parameters: { server: 'llm-server' } } : {}),
        } as Parameters<typeof resolveHarnessAdapter>[0],
        '/tmp',
        supervisor,
      ) as unknown as { getSupervisor(): ProcessSupervisor };
      expect(adapter.getSupervisor()).toBe(supervisor);
    },
  );
});
