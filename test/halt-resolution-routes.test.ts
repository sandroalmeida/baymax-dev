import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/server/app.js';
import { HaltSupervisor } from '../src/orchestrator/haltSupervisor.js';
import { ProcessSupervisor } from '../src/supervisor/supervisor.js';
import type { TerminalFrame } from '../src/server/types.js';

const RESOLVE = '/api/projects/p1/run/resolve';

describe('Halt Resolution REST Endpoints & Controls', () => {
  let app: FastifyInstance;
  let haltSupervisor: HaltSupervisor;
  let broadcastFrames: TerminalFrame[] = [];

  const mockMultiplexer = {
    broadcast: <T = unknown>(frame: TerminalFrame<T>): number => {
      broadcastFrames.push(frame as TerminalFrame);
      return 1;
    },
  };

  beforeEach(async () => {
    broadcastFrames = [];
    haltSupervisor = new HaltSupervisor({
      multiplexer: mockMultiplexer,
    });

    app = buildApp({
      haltSupervisor,
      logger: false,
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  // No project, no run: the routes act only on a named project's run, and without a database
  // there is none. The bare supervisor is never resolved through them (M10.3·4).
  describe('without a database', () => {
    it('answers 503 for the halt status of a project', async () => {
      const res = await app.inject({ method: 'GET', url: '/api/projects/p1/run/halt' });
      expect(res.statusCode).toBe(503);
      expect(res.json().error.code).toBe('DATABASE_UNAVAILABLE');
    });

    it('answers 503 to every valid action and resolves nothing', async () => {
      haltSupervisor.triggerHalt({
        taskId: 'M3.3·3',
        reason: 'HARNESS_EXECUTION_FAILED',
        message: 'CLI exited with 127',
      });
      const procSupervisor = new ProcessSupervisor();
      const killAllSpy = vi.spyOn(procSupervisor, 'killAll');
      const customApp = buildApp({ haltSupervisor, supervisor: procSupervisor, logger: false });
      await customApp.ready();

      for (const payload of [
        { action: 'retry' },
        { action: 'skip', taskId: 'M3.3·3' },
        { action: 'abort', note: 'Operator aborted execution' },
        { action: 'clarify', answers: ['SQLite'] },
      ]) {
        const res = await customApp.inject({ method: 'POST', url: RESOLVE, payload });
        expect(res.statusCode).toBe(503);
      }
      expect(haltSupervisor.isHalted).toBe(true);
      expect(killAllSpy).not.toHaveBeenCalled();
      expect(broadcastFrames.filter((frame) => !frame.type.startsWith('task:halt'))).toEqual([]);

      await customApp.close();
      procSupervisor.dispose();
    });

    it('no longer serves the project-free routes', async () => {
      for (const [method, url] of [
        ['GET', '/api/queue/halt-status'],
        ['POST', '/api/queue/resolve'],
      ] as const) {
        expect((await app.inject({ method, url, payload: { action: 'retry' } })).statusCode).toBe(
          404,
        );
      }
    });
  });

  describe('POST /api/projects/:id/run/resolve - validation, before any run is looked up', () => {
    it('returns 400 Bad Request if body is missing or invalid', async () => {
      const res = await app.inject({
        method: 'POST',
        url: RESOLVE,
        headers: { 'content-type': 'application/json' },
        body: 'not-json',
      });

      expect(res.statusCode).toBe(400);
      const body = JSON.parse(res.payload);
      expect(['BAD_REQUEST', 'FST_ERR_CTP_INVALID_JSON_BODY']).toContain(body.error.code);
    });

    it('returns 400 Bad Request if action is missing or unsupported', async () => {
      const res = await app.inject({
        method: 'POST',
        url: RESOLVE,
        payload: {
          action: 'invalid_action',
        },
      });

      expect(res.statusCode).toBe(400);
      const body = JSON.parse(res.payload);
      expect(body.error.code).toBe('BAD_REQUEST');
      expect(body.error.message).toContain(
        "Must be 'retry', 'skip', 'abort', 'clarify', 'approve', 'reply', 'add_budget', or 'extra_round'",
      );
    });

    it('returns 400 Bad Request if taskId is not a string', async () => {
      const res = await app.inject({
        method: 'POST',
        url: RESOLVE,
        payload: {
          action: 'retry',
          taskId: 12345,
        },
      });

      expect(res.statusCode).toBe(400);
      const body = JSON.parse(res.payload);
      expect(body.error.code).toBe('BAD_REQUEST');
      expect(body.error.message).toContain('taskId');
    });

    it('returns 400 Bad Request if answers is not an array of strings', async () => {
      for (const answers of ['x', [1], ['ok', null]]) {
        const res = await app.inject({
          method: 'POST',
          url: RESOLVE,
          payload: { action: 'clarify', answers },
        });
        expect(res.statusCode).toBe(400);
        expect(res.json().error.message).toContain('"answers" must be an array of strings');
      }
    });

    it('takes reply as an action, and refuses a reply that is not text or has no run (M8.4·1)', async () => {
      const notText = await app.inject({
        method: 'POST',
        url: RESOLVE,
        payload: { action: 'reply', reply: ['Go on.'] },
      });
      expect(notText.statusCode).toBe(400);
      expect(notText.json().error.message).toContain('"reply" must be a string');

      // A valid reply still needs a project's run: without a database there is none to address.
      haltSupervisor.triggerHalt({ reason: 'NEEDS_OWNER_DECISION', message: 'Which table?' });
      const noRun = await app.inject({
        method: 'POST',
        url: RESOLVE,
        payload: { action: 'reply', reply: 'The executions table.' },
      });
      expect(noRun.statusCode).toBe(503);
      expect(haltSupervisor.isHalted).toBe(true);

      const unknown = await app.inject({
        method: 'POST',
        url: RESOLVE,
        payload: { action: 'answer' },
      });
      expect(unknown.statusCode).toBe(400);
      expect(unknown.json().error.message).toContain("or 'extra_round'");
    });

    it('returns 400 Bad Request if note is not a string', async () => {
      const res = await app.inject({
        method: 'POST',
        url: RESOLVE,
        payload: {
          action: 'retry',
          note: { invalid: true },
        },
      });

      expect(res.statusCode).toBe(400);
      const body = JSON.parse(res.payload);
      expect(body.error.code).toBe('BAD_REQUEST');
      expect(body.error.message).toContain('note');
    });
  });

  describe('HaltSupervisor.resolve() direct unit tests', () => {
    it('sets isHalted to false and records previousHalt accurately', () => {
      const sup = new HaltSupervisor();
      sup.triggerHalt({
        taskId: 'M3.3·test',
        reason: 'REWORK_CAP_EXCEEDED',
        message: 'Cap reached',
      });

      expect(sup.isHalted).toBe(true);
      const res = sup.resolve({
        action: 'retry',
        note: 'Direct resolve test',
      });

      expect(res.resolved).toBe(true);
      expect(res.action).toBe('retry');
      expect(res.taskId).toBe('M3.3·test');
      expect(res.previousHalt?.reason).toBe('REWORK_CAP_EXCEEDED');
      expect(sup.isHalted).toBe(false);
      expect(sup.currentHalt).toBeUndefined();
    });

    it('resumes the run on a reply, and says where the reply went (M8.4·1)', () => {
      const supervisor = new HaltSupervisor();
      supervisor.triggerHalt({ reason: 'NEEDS_OWNER_DECISION', message: 'Which?', taskId: 'T1' });
      const resumed: unknown[] = [];
      supervisor.on('resume', (result) => resumed.push(result));
      const result = supervisor.resolve({ action: 'reply' });
      expect(result).toMatchObject({ action: 'reply', resolved: true, taskId: 'T1' });
      expect(result.message).toBe(
        "Reply sent to the agent's session for task T1; execution resuming.",
      );
      expect(supervisor.isHalted).toBe(false);
      expect(resumed).toHaveLength(1);
    });

    it('works when resolving without a prior halt', () => {
      const sup = new HaltSupervisor();
      expect(sup.isHalted).toBe(false);

      const res = sup.resolve({
        action: 'abort',
        note: 'Clean abort',
      });

      expect(res.resolved).toBe(true);
      expect(res.action).toBe('abort');
      expect(res.previousHalt).toBeUndefined();
      expect(sup.isHalted).toBe(false);
    });
  });
});
