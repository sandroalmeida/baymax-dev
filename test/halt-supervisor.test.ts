import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { HaltSupervisor } from '../src/orchestrator/haltSupervisor.js';
import type { TerminalFrame, TerminalHaltPayload } from '../src/server/types.js';

const execFileAsync = promisify(execFile);

describe('Halt Supervisor Failure Detection (M3.3·2)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'halt-supervisor-test-'));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  describe('Rework Attempt Cap Failure Detection', () => {
    it('does not halt when failed review rounds are below cap (< 3)', () => {
      const supervisor = new HaltSupervisor({ maxReworkRounds: 3 });
      const halted = supervisor.checkReworkCap(2, 3, { taskId: 'task-1' });

      expect(halted).toBe(false);
      expect(supervisor.isHalted).toBe(false);
      expect(supervisor.currentHalt).toBeUndefined();
      expect(supervisor.haltHistory).toHaveLength(0);
    });

    it('halts cleanly on 3rd failed review round (failedRounds = 3)', () => {
      const supervisor = new HaltSupervisor({ maxReworkRounds: 3 });
      const onHalt = vi.fn();
      supervisor.on('halt', onHalt);

      const halted = supervisor.checkReworkCap(3, 3, { taskId: 'task-123' });

      expect(halted).toBe(true);
      expect(supervisor.isHalted).toBe(true);
      expect(supervisor.currentHalt).toBeDefined();
      expect(supervisor.currentHalt?.reason).toBe('REWORK_CAP_EXCEEDED');
      expect(supervisor.currentHalt?.taskId).toBe('task-123');
      expect(supervisor.currentHalt?.failedRounds).toBe(3);
      expect(supervisor.currentHalt?.message).toContain('3/3 failed review rounds');
      expect(supervisor.haltHistory).toHaveLength(1);
      expect(onHalt).toHaveBeenCalledWith(supervisor.currentHalt);
    });

    it('halts when failed review rounds exceed cap (> 3)', () => {
      const supervisor = new HaltSupervisor({ maxReworkRounds: 3 });
      const halted = supervisor.checkReworkCap(4, 3, { taskId: 'task-99' });

      expect(halted).toBe(true);
      expect(supervisor.isHalted).toBe(true);
      expect(supervisor.currentHalt?.reason).toBe('REWORK_CAP_EXCEEDED');
      expect(supervisor.currentHalt?.failedRounds).toBe(4);
    });

    it('adheres to custom max rework rounds configuration', () => {
      const supervisor = new HaltSupervisor({ maxReworkRounds: 2 });
      const notHalted = supervisor.checkReworkCap(1);
      expect(notHalted).toBe(false);

      const halted = supervisor.checkReworkCap(2);
      expect(halted).toBe(true);
      expect(supervisor.isHalted).toBe(true);
      expect(supervisor.currentHalt?.message).toContain('2/2 failed review rounds');
    });
  });

  describe('CLI Crash and Unhandled Exception Handling', () => {
    it('halts on Error instance with HARNESS_EXECUTION_FAILED', () => {
      const supervisor = new HaltSupervisor();
      const err = new Error('Process killed by SIGSEGV: memory allocation failure');

      const haltEvent = supervisor.handleHarnessCrash(err, {
        taskId: 'task-crash',
        processId: 'proc-1',
        exitCode: 139,
      });

      expect(supervisor.isHalted).toBe(true);
      expect(haltEvent.reason).toBe('HARNESS_EXECUTION_FAILED');
      expect(haltEvent.taskId).toBe('task-crash');
      expect(haltEvent.processId).toBe('proc-1');
      expect(haltEvent.exitCode).toBe(139);
      expect(haltEvent.error).toBe('Process killed by SIGSEGV: memory allocation failure');
      expect(haltEvent.message).toContain('Process killed by SIGSEGV');
    });

    it('halts on non-Error object with embedded exit code', () => {
      const supervisor = new HaltSupervisor();
      const customErr = { message: 'spawn error ENOENT', exitCode: 127 };

      const haltEvent = supervisor.handleHarnessCrash(customErr, {
        taskId: 'task-enoent',
      });

      expect(supervisor.isHalted).toBe(true);
      expect(haltEvent.reason).toBe('HARNESS_EXECUTION_FAILED');
      expect(haltEvent.exitCode).toBe(127);
    });

    it('preserves existing working tree files on disk without data loss during crash', async () => {
      // Create a working tree file to simulate in-flight work
      const testFile = path.join(tmpDir, 'in-flight-work.ts');
      await fs.writeFile(testFile, 'export const pendingWork = 42;');

      const supervisor = new HaltSupervisor({ workingDirectory: tmpDir });
      supervisor.handleHarnessCrash(new Error('CLI terminated unexpectedly'), {
        taskId: 'task-uncommitted',
      });

      // Verify the in-flight file still exists with identical content
      const content = await fs.readFile(testFile, 'utf-8');
      expect(content).toBe('export const pendingWork = 42;');
      expect(supervisor.isHalted).toBe(true);
    });
  });

  describe('Working Tree Cleanliness and Foreign Git Conflict Detection', () => {
    it('halts without inspecting the daemon checkout when no repository was selected', async () => {
      const supervisor = new HaltSupervisor();
      const haltEvent = await supervisor.checkWorkingTreeCleanliness();

      expect(haltEvent?.reason).toBe('FOREIGN_GIT_CONFLICT');
      expect(haltEvent?.message).toContain('configured absolute repository path');
    });

    it('does not halt when git working tree has only permitted modifications', async () => {
      // Initialize temporary git repo
      await execFileAsync('git', ['init', '-b', 'main', tmpDir]);
      await execFileAsync('git', ['config', 'user.name', 'Tester'], { cwd: tmpDir });
      await execFileAsync('git', ['config', 'user.email', 'tester@example.com'], { cwd: tmpDir });

      const commitFile = path.join(tmpDir, 'base.txt');
      await fs.writeFile(commitFile, 'base');
      await execFileAsync('git', ['add', 'base.txt'], { cwd: tmpDir });
      await execFileAsync('git', ['commit', '-m', 'initial commit'], { cwd: tmpDir });

      // Add allowed dirty file
      const allowedFile = path.join(tmpDir, 'docs', 'tasks', 'task-1.html');
      await fs.mkdir(path.dirname(allowedFile), { recursive: true });
      await fs.writeFile(allowedFile, 'task content');

      const supervisor = new HaltSupervisor({ workingDirectory: tmpDir });
      const haltEvent = await supervisor.checkWorkingTreeCleanliness({
        repoRoot: tmpDir,
        allowedPatterns: ['docs/tasks/**'],
      });

      expect(haltEvent).toBeNull();
      expect(supervisor.isHalted).toBe(false);
    });

    it('halts with FOREIGN_GIT_CONFLICT when uncommitted files outside allowed patterns exist', async () => {
      // Initialize temporary git repo
      await execFileAsync('git', ['init', '-b', 'main', tmpDir]);
      await execFileAsync('git', ['config', 'user.name', 'Tester'], { cwd: tmpDir });
      await execFileAsync('git', ['config', 'user.email', 'tester@example.com'], { cwd: tmpDir });

      const commitFile = path.join(tmpDir, 'base.txt');
      await fs.writeFile(commitFile, 'base');
      await execFileAsync('git', ['add', 'base.txt'], { cwd: tmpDir });
      await execFileAsync('git', ['commit', '-m', 'initial commit'], { cwd: tmpDir });

      // Create a foreign untracked file
      const foreignFile = path.join(tmpDir, 'conflicting-foreign-file.ts');
      await fs.writeFile(foreignFile, 'unexpected conflict');

      const supervisor = new HaltSupervisor({ workingDirectory: tmpDir });
      const haltEvent = await supervisor.checkWorkingTreeCleanliness(
        {
          repoRoot: tmpDir,
          allowedPatterns: ['docs/tasks/**'],
        },
        { taskId: 'task-cleanliness' },
      );

      expect(haltEvent).not.toBeNull();
      expect(supervisor.isHalted).toBe(true);
      expect(haltEvent?.reason).toBe('FOREIGN_GIT_CONFLICT');
      expect(haltEvent?.taskId).toBe('task-cleanliness');
      expect(haltEvent?.foreignFiles).toContain('conflicting-foreign-file.ts');
      expect(haltEvent?.message).toContain('conflicting-foreign-file.ts');
    });
  });

  describe('Phase Result Evaluation', () => {
    it('returns null and does not halt on successful phase result', () => {
      const supervisor = new HaltSupervisor();
      const haltEvent = supervisor.evaluatePhaseResult({
        shouldHalt: false,
        taskStatus: 'QA',
      });

      expect(haltEvent).toBeNull();
      expect(supervisor.isHalted).toBe(false);
    });

    it('puts what the agent reported on the halt of a phase result (M8.3·1)', () => {
      const supervisor = new HaltSupervisor();
      const asked = supervisor.evaluatePhaseResult(
        {
          shouldHalt: true,
          haltReason: 'NEEDS_OWNER_DECISION',
          error: 'The agent needs an owner decision: two tables fit.',
          outcomeReport: {
            outcome: 'needs_owner_decision',
            summary: 'Two tables fit.',
            questions: ['Which table?'],
          },
        },
        { taskId: 'task-asks' },
      );
      expect(asked).toMatchObject({
        reason: 'NEEDS_OWNER_DECISION',
        agentSummary: 'Two tables fit.',
        agentQuestions: ['Which table?'],
      });
      const silent = supervisor.evaluatePhaseResult({
        shouldHalt: true,
        haltReason: 'STATUS_UNCHANGED',
        outcomeReport: null,
      });
      expect(silent).not.toHaveProperty('agentSummary');
      expect(silent).not.toHaveProperty('agentQuestions');
    });

    it('halts on phase result with shouldHalt: true (BLOCKED_SELF_CHECK)', () => {
      const supervisor = new HaltSupervisor();
      const haltEvent = supervisor.evaluatePhaseResult(
        {
          shouldHalt: true,
          haltReason: 'BLOCKED_SELF_CHECK',
          error: 'Unit test failed: 2 assertion errors',
          taskStatus: 'In progress',
        },
        { taskId: 'task-check' },
      );

      expect(supervisor.isHalted).toBe(true);
      expect(haltEvent?.reason).toBe('BLOCKED_SELF_CHECK');
      expect(haltEvent?.taskId).toBe('task-check');
      expect(haltEvent?.error).toContain('Unit test failed');
    });

    it('halts on phase result with clarification blocker', () => {
      const supervisor = new HaltSupervisor();
      const haltEvent = supervisor.evaluatePhaseResult(
        {
          shouldHalt: true,
          haltReason: 'NEEDS_CLARIFICATION',
          taskStatus: 'Needs clarification',
          clarificationQuestions: ['What should the default retry timeout be?'],
        },
        { taskId: 'task-clarify' },
      );

      expect(supervisor.isHalted).toBe(true);
      expect(haltEvent?.reason).toBe('NEEDS_CLARIFICATION');
      expect(haltEvent?.clarificationQuestions).toHaveLength(1);
    });
  });

  describe('WebSocket Broadcasting Integration', () => {
    it('broadcasts task:halt and task:halted frames with explanation to attached multiplexer', () => {
      const broadcastFrames: TerminalFrame[] = [];
      const mockMultiplexer = {
        broadcast: vi.fn((frame: TerminalFrame) => {
          broadcastFrames.push(frame);
          return 1;
        }),
      };

      const supervisor = new HaltSupervisor({
        multiplexer: mockMultiplexer,
      });

      supervisor.triggerHalt({
        taskId: 'task-ws-1',
        processId: 'proc-ws-1',
        reason: 'REWORK_CAP_EXCEEDED',
        message: 'Halted: Maximum review attempts exceeded (3/3 rounds).',
        failedRounds: 3,
      });

      expect(mockMultiplexer.broadcast).toHaveBeenCalledTimes(2);

      const haltFrame = broadcastFrames.find((f) => f.type === 'task:halt');
      expect(haltFrame).toBeDefined();
      expect(haltFrame?.taskId).toBe('task-ws-1');
      expect(haltFrame?.processId).toBe('proc-ws-1');
      expect(haltFrame?.chunk).toContain('Maximum review attempts exceeded');

      const haltData = haltFrame?.data as TerminalHaltPayload;
      expect(haltData.reason).toBe('REWORK_CAP_EXCEEDED');
      expect(haltData.failedRounds).toBe(3);
      expect(haltData.taskId).toBe('task-ws-1');

      const haltedFrame = broadcastFrames.find((f) => f.type === 'task:halted');
      expect(haltedFrame).toBeDefined();
      expect(haltedFrame?.data).toEqual(haltData);
    });

    it('attaches multiplexer dynamically via attachMultiplexer', () => {
      const supervisor = new HaltSupervisor();
      const mockMultiplexer = {
        broadcast: vi.fn(() => 1),
      };

      supervisor.attachMultiplexer(mockMultiplexer);
      supervisor.triggerHalt({
        reason: 'HARNESS_EXECUTION_FAILED',
        message: 'Process killed',
      });

      expect(mockMultiplexer.broadcast).toHaveBeenCalled();
    });

    it('safely handles halt without attached multiplexer without throwing', () => {
      const supervisor = new HaltSupervisor();
      expect(() => {
        supervisor.triggerHalt({
          reason: 'STATUS_UNCHANGED',
          message: 'Task did not transition',
        });
      }).not.toThrow();

      expect(supervisor.isHalted).toBe(true);
    });
  });

  describe('Lifecycle State Transitions (resume and reset)', () => {
    it('resumes from halted state and clears current halt event', () => {
      const supervisor = new HaltSupervisor();
      const onResume = vi.fn();
      supervisor.on('resume', onResume);

      supervisor.triggerHalt({
        reason: 'NEEDS_CLARIFICATION',
        message: 'Pending developer input',
      });
      expect(supervisor.isHalted).toBe(true);

      supervisor.resume();
      expect(supervisor.isHalted).toBe(false);
      expect(supervisor.currentHalt).toBeUndefined();
      expect(supervisor.haltHistory).toHaveLength(1); // History preserved
      expect(onResume).toHaveBeenCalledTimes(1);
    });

    it('resets supervisor and clears both current halt and halt history', () => {
      const supervisor = new HaltSupervisor();
      const onReset = vi.fn();
      supervisor.on('reset', onReset);

      supervisor.triggerHalt({
        reason: 'HARNESS_EXECUTION_FAILED',
        message: 'Harness crash',
      });

      supervisor.reset();
      expect(supervisor.isHalted).toBe(false);
      expect(supervisor.currentHalt).toBeUndefined();
      expect(supervisor.haltHistory).toHaveLength(0);
      expect(onReset).toHaveBeenCalledTimes(1);
    });
  });
});
