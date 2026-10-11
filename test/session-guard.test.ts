import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ClaudeCodeAdapter } from '../src/supervisor/adapters/claude.js';
import { CodexAdapter } from '../src/supervisor/adapters/codex.js';
import { ResumedSessionGuard } from '../src/supervisor/sessionGuard.js';
import type { ActiveProcess } from '../src/supervisor/types.js';

/**
 * A reply must go on in the session that halted (M8.4·1). The guard judges the first session ID a
 * resumed process reports, and stops the process when it is another one.
 */
describe('ResumedSessionGuard', () => {
  const session = (sessionId: string) => ({ kind: 'session' as const, sessionId, raw: {} });
  const process = () => {
    const signals: string[] = [];
    const handle: ActiveProcess = {
      id: 'p',
      pid: 1,
      command: 'cli',
      args: [],
      startedAt: 0,
      kill: (signal = 'SIGTERM') => (signals.push(`kill:${signal}`), true),
      cancel: async (options) => {
        signals.push(`cancel:${options?.signal}`);
        return { cancelled: true } as never;
      },
    };
    return { handle, signals };
  };

  it('watches nothing when no session is to be continued', () => {
    const { handle, signals } = process();
    const guard = new ResumedSessionGuard(undefined);
    guard.attach(handle);
    guard.observe(session('anything'));
    expect(signals).toEqual([]);
    expect(guard.result(0)).toBeUndefined();
  });

  it('lets the same session go on', () => {
    const { handle, signals } = process();
    const guard = new ResumedSessionGuard('s1');
    guard.attach(handle);
    guard.observe(session('s1'));
    // Only the first session event is judged.
    guard.observe(session('s2'));
    expect(signals).toEqual([]);
    expect(guard.result(0)).toBeUndefined();
    expect(guard.result(3)).toBeUndefined();
  });

  it('stops the process once, when another session answers', () => {
    const { handle, signals } = process();
    const guard = new ResumedSessionGuard('s1');
    guard.attach(handle);
    guard.observe({ kind: 'text', text: 'hello', raw: {} });
    expect(signals).toEqual([]);
    guard.observe(session('s2'));
    guard.observe(session('s1'));
    expect(signals).toEqual(['cancel:SIGTERM']);
    expect(guard.result(1)).toEqual({ expected: 's1', reported: 's2' });
    expect(guard.result(0)).toEqual({ expected: 's1', reported: 's2' });
  });

  it('stops a process handed over after the other session was seen, and one with no cancel', () => {
    const { handle, signals } = process();
    const guard = new ResumedSessionGuard('s1');
    guard.observe(session('s2'));
    delete handle.cancel;
    guard.attach(handle);
    expect(signals).toEqual(['kill:SIGTERM']);
  });

  it('holds a run that exited 0 and named no session as lost, and a failed one as failed', () => {
    const guard = new ResumedSessionGuard('s1');
    expect(guard.result(0)).toEqual({ expected: 's1', reported: null });
    expect(guard.result(1)).toBeUndefined();
  });
});

describe('a resumed run through the adapters', () => {
  let dir: string;
  let cli: string;

  beforeAll(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'baymax-session-guard-')));
    cli = path.join(dir, 'mock-cli');
    // The prompt scripts the run: `<format> <session or none> <exit code> <linger ms>`.
    fs.writeFileSync(
      cli,
      `#!/usr/bin/env node
const [format, session, exit, linger] = process.argv[process.argv.length - 1].split(' ');
const say = (event) => console.log(JSON.stringify(event));
if (session !== 'none') {
  say(format === 'codex'
    ? { type: 'thread.started', thread_id: session }
    : { type: 'system', subtype: 'init', session_id: session });
}
setTimeout(() => {
  say(format === 'codex'
    ? { type: 'item.completed', item: { id: 'i', type: 'agent_message', text: 'went on' } }
    : { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'went on' }] } });
  process.exit(Number(exit));
}, Number(linger));
`,
      { mode: 0o755 },
    );
  });

  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  const adapters = [
    ['claude', () => new ClaudeCodeAdapter({ connectionRegistry: null })],
    ['codex', () => new CodexAdapter()],
  ] as const;

  it.each(adapters)('%s: the same session goes on to its end', async (format, make) => {
    const adapter = make();
    const result = await adapter.execute(`${format} s1 0 50`, dir, {
      binaryPath: cli,
      resumeSessionId: 's1',
    });
    expect(result).toMatchObject({ exitCode: 0, sessionId: 's1' });
    expect(result.sessionLost).toBeUndefined();
    expect(result.stdout).toContain('went on');
    adapter.dispose();
  });

  it.each(adapters)(
    '%s: another session is stopped before it goes on',
    async (format, make) => {
      const adapter = make();
      const started = Date.now();
      const result = await adapter.execute(`${format} other 0 20000`, dir, {
        binaryPath: cli,
        resumeSessionId: 's1',
      });
      // It would have run 20 s and exited 0.
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(result.sessionLost).toEqual({ expected: 's1', reported: 'other' });
      expect(result.exitCode).not.toBe(0);
      expect(result.stdout).not.toContain('went on');
      adapter.dispose();
    },
    20_000,
  );

  it.each(adapters)(
    '%s: a run that names no session is lost only when it exits 0',
    async (format, make) => {
      const adapter = make();
      const options = { binaryPath: cli, resumeSessionId: 's1' };
      expect((await adapter.execute(`${format} none 0 10`, dir, options)).sessionLost).toEqual({
        expected: 's1',
        reported: null,
      });
      const failed = await adapter.execute(`${format} none 3 10`, dir, options);
      expect(failed.exitCode).toBe(3);
      expect(failed.sessionLost).toBeUndefined();
      adapter.dispose();
    },
  );

  it.each(adapters)(
    '%s: a run that continues nothing is never stopped for its session',
    async (format, make) => {
      const adapter = make();
      const result = await adapter.execute(`${format} whatever 0 50`, dir, { binaryPath: cli });
      expect(result).toMatchObject({ exitCode: 0, sessionId: 'whatever' });
      expect(result.sessionLost).toBeUndefined();
      adapter.dispose();
    },
  );
});
