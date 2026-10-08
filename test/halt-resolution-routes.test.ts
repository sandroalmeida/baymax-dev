import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/server/app.js';
import { HaltSupervisor } from '../src/orchestrator/haltSupervisor.js';
import { ProcessSupervisor } from '../src/supervisor/supervisor.js';
import type { TerminalFrame } from '../src/server/types.js';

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

  describe('GET /api/queue/halt-status', () => {
    it('returns unhalted state when no halt has occurred', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/queue/halt-status',
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.payload);
      expect(body.data).toBeDefined();
      expect(body.data.isHalted).toBe(false);
      expect(body.data.currentHalt).toBeNull();
      expect(body.data.haltCount).toBe(0);
      expect(Array.isArray(body.data.history)).toBe(true);
      expect(body.data.history).toHaveLength(0);
    });

    it('returns active halt details when supervisor is halted', async () => {
      haltSupervisor.triggerHalt({
        taskId: 'M3.3·2',
        reason: 'REWORK_CAP_EXCEEDED',
        message: 'Review rework cap reached 3 failed attempts.',
        failedRounds: 3,
      });

      const res = await app.inject({
        method: 'GET',
        url: '/api/queue/halt-status',
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.payload);
      expect(body.data.isHalted).toBe(true);
      expect(body.data.currentHalt).toBeDefined();
      expect(body.data.currentHalt.taskId).toBe('M3.3·2');
      expect(body.data.currentHalt.reason).toBe('REWORK_CAP_EXCEEDED');
      expect(body.data.haltCount).toBe(1);
      expect(body.data.history).toHaveLength(1);
    });
  });

  describe('POST /api/queue/resolve - Validation', () => {
    it('returns 400 Bad Request if body is missing or invalid', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/queue/resolve',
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
        url: '/api/queue/resolve',
        payload: {
          action: 'invalid_action',
        },
      });

      expect(res.statusCode).toBe(400);
      const body = JSON.parse(res.payload);
      expect(body.error.code).toBe('BAD_REQUEST');
      expect(body.error.message).toContain(
        "Must be 'retry', 'skip', 'abort', 'clarify', 'approve', or 'reply'",
      );
    });

    it('returns 400 Bad Request if taskId is not a string', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/queue/resolve',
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
          url: '/api/queue/resolve',
          payload: { action: 'clarify', answers },
        });
        expect(res.statusCode).toBe(400);
        expect(res.json().error.message).toContain('"answers" must be an array of strings');
      }
    });

    it('takes reply as an action, and refuses a reply that is not text or has no queue run (M8.4·1)', async () => {
      const notText = await app.inject({
        method: 'POST',
        url: '/api/queue/resolve',
        payload: { action: 'reply', reply: ['Go on.'] },
      });
      expect(notText.statusCode).toBe(400);
      expect(notText.json().error.message).toContain('"reply" must be a string');

      // Without a queue run there is no session a reply could continue.
      haltSupervisor.triggerHalt({ reason: 'NEEDS_OWNER_DECISION', message: 'Which table?' });
      const noRun = await app.inject({
        method: 'POST',
        url: '/api/queue/resolve',
        payload: { action: 'reply', reply: 'The executions table.' },
      });
      expect(noRun.statusCode).toBe(409);
      expect(noRun.json().error.message).toContain('needs a queue run');
      expect(haltSupervisor.isHalted).toBe(true);

      const unknown = await app.inject({
        method: 'POST',
        url: '/api/queue/resolve',
        payload: { action: 'answer' },
      });
      expect(unknown.statusCode).toBe(400);
      expect(unknown.json().error.message).toContain("or 'reply'");
    });

    it('refuses clarify with 409 when there is no queue run to write answers to', async () => {
      haltSupervisor.triggerHalt({ reason: 'NEEDS_CLARIFICATION', message: 'Which database?' });
      const res = await app.inject({
        method: 'POST',
        url: '/api/queue/resolve',
        payload: { action: 'clarify', answers: ['SQLite'] },
      });
      expect(res.statusCode).toBe(409);
      expect(haltSupervisor.isHalted).toBe(true);
    });

    it('returns 400 Bad Request if note is not a string', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/queue/resolve',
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

    it('returns 409 Conflict if attempting to retry when not halted', async () => {
      expect(haltSupervisor.isHalted).toBe(false);

      const res = await app.inject({
        method: 'POST',
        url: '/api/queue/resolve',
        payload: {
          action: 'retry',
        },
      });

      expect(res.statusCode).toBe(409);
      const body = JSON.parse(res.payload);
      expect(body.error.code).toBe('NOT_HALTED');
      expect(body.error.message).toContain('not currently halted');
    });

    it('returns 409 Conflict if attempting to skip when not halted', async () => {
      expect(haltSupervisor.isHalted).toBe(false);

      const res = await app.inject({
        method: 'POST',
        url: '/api/queue/resolve',
        payload: {
          action: 'skip',
          taskId: 'M3.3·3',
        },
      });

      expect(res.statusCode).toBe(409);
      const body = JSON.parse(res.payload);
      expect(body.error.code).toBe('NOT_HALTED');
    });

    it('allows retry when force: true even if not currently halted', async () => {
      expect(haltSupervisor.isHalted).toBe(false);

      const res = await app.inject({
        method: 'POST',
        url: '/api/queue/resolve',
        payload: {
          action: 'retry',
          force: true,
          note: 'Forced restart',
        },
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.payload);
      expect(body.data.action).toBe('retry');
      expect(body.data.resolved).toBe(true);
    });
  });

  describe('POST /api/queue/resolve - Actions', () => {
    it('successfully resolves halted state with retry', async () => {
      haltSupervisor.triggerHalt({
        taskId: 'M3.3·1',
        reason: 'NEEDS_CLARIFICATION',
        message: 'Waiting for clarification',
      });
      expect(haltSupervisor.isHalted).toBe(true);

      const onResolve = vi.fn();
      const onRetry = vi.fn();
      const onResume = vi.fn();
      haltSupervisor.on('resolve', onResolve);
      haltSupervisor.on('retry', onRetry);
      haltSupervisor.on('resume', onResume);

      const res = await app.inject({
        method: 'POST',
        url: '/api/queue/resolve',
        payload: {
          action: 'retry',
          note: 'Clarification addressed in report',
        },
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.payload);
      expect(body.data.action).toBe('retry');
      expect(body.data.resolved).toBe(true);
      expect(body.data.taskId).toBe('M3.3·1');
      expect(body.data.note).toBe('Clarification addressed in report');
      expect(body.data.previousHalt.reason).toBe('NEEDS_CLARIFICATION');

      expect(haltSupervisor.isHalted).toBe(false);
      expect(haltSupervisor.currentHalt).toBeUndefined();

      expect(onResolve).toHaveBeenCalledOnce();
      expect(onRetry).toHaveBeenCalledOnce();
      expect(onResume).toHaveBeenCalledOnce();

      // Check WebSocket frame
      const frame = broadcastFrames.find((f) => f.type === 'task:resumed');
      expect(frame).toBeDefined();
      expect(frame?.taskId).toBe('M3.3·1');
    });

    it('successfully resolves halted state with skip', async () => {
      haltSupervisor.triggerHalt({
        taskId: 'M3.3·2',
        reason: 'FOREIGN_GIT_CONFLICT',
        message: 'Uncommitted foreign files detected',
      });
      expect(haltSupervisor.isHalted).toBe(true);

      const onResolve = vi.fn();
      const onSkip = vi.fn();
      haltSupervisor.on('resolve', onResolve);
      haltSupervisor.on('skip', onSkip);

      const res = await app.inject({
        method: 'POST',
        url: '/api/queue/resolve',
        payload: {
          action: 'skip',
          taskId: 'M3.3·2',
          note: 'Skipped until working tree is cleaned up',
        },
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.payload);
      expect(body.data.action).toBe('skip');
      expect(body.data.resolved).toBe(true);
      expect(body.data.taskId).toBe('M3.3·2');
      expect(body.data.note).toBe('Skipped until working tree is cleaned up');

      expect(haltSupervisor.isHalted).toBe(false);
      expect(onResolve).toHaveBeenCalledOnce();
      expect(onSkip).toHaveBeenCalledOnce();

      // Check WebSocket frame
      const frame = broadcastFrames.find((f) => f.type === 'task:skipped');
      expect(frame).toBeDefined();
      expect(frame?.taskId).toBe('M3.3·2');
    });

    it('successfully resolves with abort and signals process supervisor killAll', async () => {
      haltSupervisor.triggerHalt({
        taskId: 'M3.3·3',
        reason: 'HARNESS_EXECUTION_FAILED',
        message: 'CLI exited with 127',
      });

      const procSupervisor = new ProcessSupervisor();
      const killAllSpy = vi.spyOn(procSupervisor, 'killAll');

      const customApp = buildApp({
        haltSupervisor,
        supervisor: procSupervisor,
        logger: false,
      });
      await customApp.ready();

      const onResolve = vi.fn();
      const onAbort = vi.fn();
      haltSupervisor.on('resolve', onResolve);
      haltSupervisor.on('abort', onAbort);

      const res = await customApp.inject({
        method: 'POST',
        url: '/api/queue/resolve',
        payload: {
          action: 'abort',
          note: 'Operator aborted execution',
        },
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.payload);
      expect(body.data.action).toBe('abort');
      expect(body.data.resolved).toBe(true);

      expect(haltSupervisor.isHalted).toBe(false);
      expect(killAllSpy).toHaveBeenCalledWith('SIGTERM');
      expect(onResolve).toHaveBeenCalledOnce();
      expect(onAbort).toHaveBeenCalledOnce();

      // Check WebSocket frame
      const frame = broadcastFrames.find((f) => f.type === 'queue:aborted');
      expect(frame).toBeDefined();

      await customApp.close();
      procSupervisor.dispose();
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
