import type { HarnessAdapter } from '../../src/supervisor/types.js';

/**
 * Captured CLI recordings predate requested outcome reports and end in plain text. Replay their
 * exact events for transcript/usage/sandbox checks as unrequested output. Requested schema
 * transport and phase validation have dedicated supervised fixtures.
 */
export function recordedHarnessFixture(adapter: HarnessAdapter): HarnessAdapter {
  return {
    kind: adapter.kind,
    name: adapter.name,
    readsEvents: adapter.readsEvents,
    resumesSessions: adapter.resumesSessions,
    reportsSessionUsage: adapter.reportsSessionUsage,
    execute: adapter.execute.bind(adapter),
  };
}
