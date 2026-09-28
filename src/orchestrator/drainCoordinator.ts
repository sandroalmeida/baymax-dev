import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseManager } from '../db/connection.js';
import { ProjectStore } from '../db/projects.js';
import { PipelineStore } from '../db/pipelines.js';
import { QueueStore, type QueueItemRecord } from '../db/queue.js';
import { execGit, findGitRoot, assertMainBranch, getRemoteDivergence } from '../catalog/git.js';
import { getWorkingTreeStatus } from '../catalog/cleanliness.js';
import type { HarnessAdapter } from '../supervisor/types.js';
import { runRefinementPhase, resolveHarnessAdapter } from './phases/refine.js';
import { runImplementationPhase } from './phases/implement.js';
import { runReviewPhase } from './phases/review.js';
import { runReworkPhase } from './phases/rework.js';
import { runFinalizeVerification } from './phases/finalize.js';
import { resolveCompanionWriteupPath } from './phases/finalize.js';
import { executeAtomicCommitAndPush, pushBranch } from './gitCommit.js';
import { mutatePostPushDone } from './doneMutator.js';
import { DrainStateMachine } from './stateMachine.js';
import { evaluateReportReviewGate } from './evaluator.js';
import { assertRepositoryFileContained, resolveRepositoryTaskRoot } from './repository.js';
import type { DrainPhase, PipelineStageConfig } from './types.js';
import type { HaltSupervisor } from './haltSupervisor.js';
import type { TerminalMultiplexer } from '../server/ws/terminal.js';

type HarnessPhase = Exclude<DrainPhase, 'finalize'>;

export interface DrainRunStatus {
  runId: string | null;
  state: 'idle' | 'running' | 'halted' | 'completed';
  projectId: string | null;
  repositoryPath: string | null;
  taskId: string | null;
  phase: DrainPhase | null;
  completedTasks: number;
  message: string | null;
}

export interface DrainCoordinatorOptions {
  db: DatabaseManager;
  haltSupervisor: HaltSupervisor;
  multiplexer?: TerminalMultiplexer;
  adapterFactory?: (phase: HarnessPhase, stage: PipelineStageConfig) => HarnessAdapter;
  finalize?: (taskFilePath: string, repositoryPath: string) => Promise<void>;
}

export class DrainStartError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
  ) {
    super(message);
  }
}

class UnsafeBundleError extends Error {}

/** HEAD moved, or local main diverged from origin/main, outside the active task's own commits. */
class UnauthorizedCommitError extends Error {}

/** origin/main has commits local main lacks: the remote moved, nothing local is unauthorized. */
class RemoteDivergedError extends Error {}

function gitSafetyReason(error: unknown, fallback: string): string {
  if (error instanceof UnauthorizedCommitError) return 'UNAUTHORIZED_COMMITS_DETECTED';
  if (error instanceof RemoteDivergedError) return 'REMOTE_DIVERGED';
  if (error instanceof FinalizeStepError) return error.reason;
  return fallback;
}

/**
 * Commits finalize created for one task. Kept per repository so a failed push is resumed by
 * pushing the same commit on the next run instead of restaging, and never counted as complete.
 * Held in memory only: after a daemon restart the start preflight halts naming the commits.
 */
interface FinalizeProgress {
  taskFilePath: string;
  taskCommitSha?: string;
  taskPushed: boolean;
  /** Set once the Done docs commit exists locally; cleared with the whole record once pushed. */
  doneCommitSha?: string;
}

const short = (sha: string) => sha.slice(0, 7);

/** The start preflight fetches inside the HTTP request, so it gets seconds, not the push's minutes. */
const START_FETCH_TIMEOUT_MS = 30_000;

/** A finalize step failed; carries that step's own halt reason instead of a harness failure. */
class FinalizeStepError extends Error {
  constructor(
    message: string,
    readonly reason: string,
  ) {
    super(message);
  }
}

async function resolveTaskFile(repositoryPath: string, href: string): Promise<string> {
  if (path.isAbsolute(href) || href.includes('\\') || href.split('/').includes('..')) {
    throw new Error(`Invalid queued task path: ${href}`);
  }
  const taskRoot = await resolveRepositoryTaskRoot(repositoryPath);
  const file = await fs.realpath(path.resolve(taskRoot, href));
  const relative = path.relative(taskRoot, file);
  if (
    !relative ||
    relative.startsWith('..') ||
    path.isAbsolute(relative) ||
    path.extname(file) !== '.html' ||
    path.basename(file) === 'index.html'
  ) {
    throw new Error(`Invalid queued task path: ${href}`);
  }
  return file;
}

async function readHead(repositoryPath: string): Promise<string> {
  const { stdout } = await execGit(['rev-parse', 'HEAD'], { cwd: repositoryPath });
  return stdout.trim();
}

async function assertSafeGit(repositoryPath: string, requireClean: boolean): Promise<void> {
  const root = await findGitRoot(repositoryPath);
  if ((await fs.realpath(root)) !== repositoryPath) {
    throw new Error('Registered project path is not the Git repository root');
  }
  await assertMainBranch(repositoryPath);
  const { stdout: conflicts } = await execGit(['ls-files', '-u'], { cwd: repositoryPath });
  if (conflicts.trim()) throw new Error('Git working tree has unresolved conflicts');
  if (requireClean) {
    const { stdout: status } = await execGit(['status', '--porcelain=v1', '-uall'], {
      cwd: repositoryPath,
    });
    if (status.trim()) {
      const files = status
        .split('\n')
        .map((line) => line.slice(3).trim())
        .filter(Boolean);
      throw new Error(`Git working tree has uncommitted changes: ${files.join(', ')}`);
    }
  }
}

export class DrainCoordinator {
  private status: DrainRunStatus = {
    runId: null,
    state: 'idle',
    projectId: null,
    repositoryPath: null,
    taskId: null,
    phase: null,
    completedTasks: 0,
    message: null,
  };
  private pending: Promise<void> | null = null;
  private starting = false;
  private readonly finalizeProgress = new Map<string, FinalizeProgress>();

  constructor(private readonly options: DrainCoordinatorOptions) {}

  get isRunning(): boolean {
    return this.starting || this.status.state === 'running';
  }

  getStatus(): DrainRunStatus {
    return { ...this.status };
  }

  async waitForCompletion(): Promise<DrainRunStatus> {
    await this.pending;
    return this.getStatus();
  }

  async start(projectId: string): Promise<DrainRunStatus> {
    if (this.isRunning) throw new DrainStartError('A queue run is already active', 409);
    if (this.options.haltSupervisor.isHalted) {
      throw new DrainStartError('Resolve the current halt before starting a queue', 409);
    }
    this.starting = true;
    try {
      const db = this.options.db.getDatabase();
      const project = new ProjectStore(db).getProject(projectId);
      if (!project) throw new DrainStartError(`Unknown project ID: ${projectId}`, 404);
      const items = new QueueStore(db).list(projectId);
      if (items.length === 0) throw new DrainStartError('Project queue is empty', 409);

      let repositoryPath: string;
      try {
        repositoryPath = await fs.realpath(project.path);
        if (repositoryPath !== project.path) throw new Error('Registered project path has changed');
        await assertSafeGit(repositoryPath, true);
        await this.assertRemoteState(repositoryPath, true);
        let unfinished = this.unpublishedCommits(repositoryPath).length;
        for (const item of items) {
          const taskFile = await resolveTaskFile(repositoryPath, item.href);
          if ((await new DrainStateMachine().evaluateFile(taskFile)).action !== 'complete')
            unfinished++;
        }
        if (unfinished === 0) throw new Error('Queue has no unfinished tasks');
      } catch (error) {
        throw new DrainStartError(
          `Queue preflight failed: ${error instanceof Error ? error.message : String(error)}`,
          409,
        );
      }

      this.status = {
        runId: crypto.randomUUID(),
        state: 'running',
        projectId,
        repositoryPath,
        taskId: null,
        phase: null,
        completedTasks: 0,
        message: null,
      };
      const snapshot = this.getStatus();
      this.pending = this.run(items, repositoryPath).catch((error: unknown) => {
        this.halt(error instanceof Error ? error.message : String(error), 'UNEXPECTED_STATUS');
      });
      return snapshot;
    } finally {
      this.starting = false;
    }
  }

  private async run(items: QueueItemRecord[], repositoryPath: string): Promise<void> {
    const db = this.options.db.getDatabase();
    const pipelines = new PipelineStore(db);
    try {
      await this.publishPendingCommits(repositoryPath);
    } catch (error) {
      this.halt(
        error instanceof Error ? error.message : String(error),
        gitSafetyReason(error, 'GIT_PUSH_FAILED'),
      );
      return;
    }
    // Taken once per run: HEAD may only move through the active task's own finalize commits.
    let expectedHead = await readHead(repositoryPath);
    for (const item of items) {
      const taskFilePath = await resolveTaskFile(repositoryPath, item.href);
      if ((await new DrainStateMachine().evaluateFile(taskFilePath)).action === 'complete')
        continue;
      const pipeline = pipelines.getPipeline(item.assignedPipeline);
      if (!pipeline) {
        this.halt(`Unknown pipeline ID: ${item.assignedPipeline}`, 'UNEXPECTED_STATUS', item.id);
        return;
      }
      const machine = new DrainStateMachine({ repoRoot: repositoryPath, pipeline });
      this.status.taskId = item.id;
      while (true) {
        try {
          await this.assertProjectStillRegistered(repositoryPath);
          await this.assertTaskFileStillContained(repositoryPath, item.href, taskFilePath);
          await assertSafeGit(repositoryPath, false);
          await this.validateDirtyBundle(taskFilePath, repositoryPath);
          await this.assertHeadUnchanged(repositoryPath, expectedHead);
        } catch (error) {
          this.halt(
            error instanceof Error ? error.message : String(error),
            gitSafetyReason(error, 'FOREIGN_GIT_CONFLICT'),
            item.id,
          );
          return;
        }
        const decision = await machine.evaluateFile(taskFilePath);
        if (decision.action === 'halt') {
          this.halt(decision.message, decision.reason, item.id);
          return;
        }
        if (decision.action === 'complete') {
          await assertSafeGit(repositoryPath, true);
          this.status.completedTasks += 1;
          break;
        }

        const phase = decision.phase;
        if (phase === 'finalize') {
          // A QA badge alone never authorizes a commit; the report's newest review must pass.
          const gate = evaluateReportReviewGate(await fs.readFile(taskFilePath, 'utf8'));
          if (!gate.authorized) {
            this.halt(gate.message, gate.haltReason ?? 'REVIEW_GATE_FAILED', item.id);
            return;
          }
        }
        this.status.phase = phase;
        this.options.multiplexer?.broadcast({
          type: 'task:stage_start',
          timestamp: new Date().toISOString(),
          taskId: item.id,
          data: {
            taskFile: taskFilePath,
            phase,
            harness: decision.stageConfig?.harness ?? 'finalize',
            model: decision.stageConfig?.model,
          },
        });
        try {
          if (phase === 'finalize') {
            // The default finalize returns the HEAD it published; the injected hook is trusted.
            expectedHead =
              (await this.finalize(taskFilePath, repositoryPath, item.href)) ??
              (await readHead(repositoryPath));
          } else {
            const result = await this.executePhase(
              phase,
              taskFilePath,
              repositoryPath,
              decision.stageConfig,
            );
            if (!result.success || result.shouldHalt) {
              this.halt(
                result.error ?? `Phase ${phase} failed`,
                result.haltReason ?? 'HARNESS_EXECUTION_FAILED',
                item.id,
              );
              return;
            }
          }
          await this.assertProjectStillRegistered(repositoryPath);
          await this.assertTaskFileStillContained(repositoryPath, item.href, taskFilePath);
          await this.assertHeadUnchanged(repositoryPath, expectedHead);
          const after = await machine.evaluateFile(taskFilePath);
          const valid =
            (phase === 'refine' && after.taskStatus === 'Ready') ||
            (phase === 'implement' && after.taskStatus === 'In Review') ||
            (phase === 'review' &&
              (after.taskStatus === 'QA' || after.taskStatus === 'In progress')) ||
            (phase === 'rework' && after.taskStatus === 'In Review') ||
            (phase === 'finalize' && after.taskStatus === 'Done');
          if (!valid) {
            this.halt(
              `Phase ${phase} did not produce its expected disk transition`,
              'STATUS_UNCHANGED',
              item.id,
            );
            return;
          }
          this.options.multiplexer?.broadcast({
            type: 'task:stage_complete',
            timestamp: new Date().toISOString(),
            taskId: item.id,
            data: { exitCode: 0, newDiskBadge: after.taskStatus },
          });
        } catch (error) {
          this.halt(
            error instanceof Error ? error.message : String(error),
            error instanceof UnsafeBundleError
              ? 'FOREIGN_GIT_CONFLICT'
              : gitSafetyReason(error, 'HARNESS_EXECUTION_FAILED'),
            item.id,
          );
          return;
        }
      }
    }
    this.status.state = 'completed';
    this.status.taskId = null;
    this.status.phase = null;
    this.status.message = `Completed ${this.status.completedTasks} queued task(s)`;
  }

  private async assertProjectStillRegistered(repositoryPath: string): Promise<void> {
    const projectId = this.status.projectId;
    const project = projectId
      ? new ProjectStore(this.options.db.getDatabase()).getProject(projectId)
      : null;
    if (!project || project.path !== repositoryPath) {
      throw new UnsafeBundleError('Selected project registration changed during the queue run');
    }
    try {
      if ((await fs.realpath(project.path)) !== repositoryPath) {
        throw new Error('registered path no longer resolves to the selected repository');
      }
    } catch (error) {
      throw new UnsafeBundleError(
        `Selected project registration changed during the queue run: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private async assertTaskFileStillContained(
    repositoryPath: string,
    href: string,
    expectedPath: string,
  ): Promise<void> {
    let currentPath: string;
    try {
      currentPath = await resolveTaskFile(repositoryPath, href);
    } catch (error) {
      throw new UnsafeBundleError(
        `Queued task containment changed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (currentPath !== expectedPath) {
      throw new UnsafeBundleError(`Queued task path changed: ${href}`);
    }
  }

  private async executePhase(
    phase: HarnessPhase,
    taskFilePath: string,
    repositoryPath: string,
    stageConfig?: PipelineStageConfig,
  ) {
    if (!stageConfig) throw new Error(`No pipeline stage configured for ${phase}`);
    await this.assertProjectStillRegistered(repositoryPath);
    const adapter =
      this.options.adapterFactory?.(phase, stageConfig) ?? resolveHarnessAdapter(stageConfig);
    const taskId = this.status.taskId ?? undefined;
    const options = {
      taskFilePath,
      workingDirectory: repositoryPath,
      stageConfig,
      adapter,
      onStdoutChunk: (chunk: string) =>
        this.options.multiplexer?.broadcast({
          type: 'task:stdout',
          timestamp: new Date().toISOString(),
          taskId,
          chunk,
          data: { chunk },
        }),
      onStderrChunk: (chunk: string) =>
        this.options.multiplexer?.broadcast({
          type: 'task:stderr',
          timestamp: new Date().toISOString(),
          taskId,
          chunk,
          data: { chunk },
        }),
    };
    switch (phase) {
      case 'refine':
        return runRefinementPhase(options);
      case 'implement':
        return runImplementationPhase(options);
      case 'review':
        return runReviewPhase(options);
      case 'rework':
        return runReworkPhase(options);
    }
  }

  private async assertHeadUnchanged(repositoryPath: string, expectedHead: string): Promise<void> {
    const head = await readHead(repositoryPath);
    if (head !== expectedHead) {
      throw new UnauthorizedCommitError(
        `HEAD moved outside the active task's own commits (expected ${short(expectedHead)}, found ${short(head)})`,
      );
    }
  }

  /** Commits this coordinator created and has not yet published, oldest first. */
  private unpublishedCommits(repositoryPath: string): string[] {
    const progress = this.finalizeProgress.get(repositoryPath);
    if (!progress) return [];
    const commits: string[] = [];
    if (progress.taskCommitSha && !progress.taskPushed) commits.push(progress.taskCommitSha);
    if (progress.doneCommitSha) commits.push(progress.doneCommitSha);
    return commits;
  }

  /**
   * Brings the finalize record in line with the repository after a fetch. A recorded commit that
   * reached origin/main by any route (a manual push, a push the server applied after the client
   * gave up) counts as published. One that is on neither main nor origin/main was removed by hand:
   * the record is cleared and this call halts once, naming it, so the next start follows the
   * normal ahead rules instead of staying wedged.
   */
  private async reconcileFinalizeProgress(repositoryPath: string): Promise<void> {
    const progress = this.finalizeProgress.get(repositoryPath);
    if (!progress) return;
    const contains = async (ref: string, sha: string) => {
      try {
        await execGit(['merge-base', '--is-ancestor', sha, ref], { cwd: repositoryPath });
        return true;
      } catch {
        return false;
      }
    };
    const recorded = [
      progress.taskPushed ? undefined : progress.taskCommitSha,
      progress.doneCommitSha,
    ];
    for (const sha of recorded) {
      if (!sha) continue;
      if (await contains('refs/remotes/origin/main', sha)) continue;
      if (!(await contains('refs/heads/main', sha))) {
        this.finalizeProgress.delete(repositoryPath);
        throw new UnauthorizedCommitError(
          `Recorded finalize commit ${short(sha)} for ${progress.taskFilePath} is on neither main nor origin/main;` +
            ' the record is cleared and the next start follows the normal rules',
        );
      }
    }
    if (
      progress.doneCommitSha &&
      (await contains('refs/remotes/origin/main', progress.doneCommitSha))
    ) {
      this.finalizeProgress.delete(repositoryPath);
      return;
    }
    if (
      progress.taskCommitSha &&
      !progress.taskPushed &&
      (await contains('refs/remotes/origin/main', progress.taskCommitSha))
    ) {
      progress.taskPushed = true;
    }
  }

  /**
   * Local main may be ahead of origin/main only by this coordinator's own unpublished commits,
   * and never behind it. With no origin remote there is nothing to compare against.
   */
  private async assertRemoteState(repositoryPath: string, fetch: boolean): Promise<void> {
    const divergence = await getRemoteDivergence(repositoryPath, {
      fetch,
      fetchTimeoutMs: START_FETCH_TIMEOUT_MS,
    });
    if (!divergence.hasRemote) return;
    if (divergence.behind > 0) {
      throw new RemoteDivergedError(
        `Local main is ${divergence.behind} commit(s) behind origin/main; update main before running`,
      );
    }
    await this.reconcileFinalizeProgress(repositoryPath);
    const expected = this.unpublishedCommits(repositoryPath);
    if (divergence.ahead.join(' ') !== expected.join(' ')) {
      const ahead = divergence.ahead.length
        ? `Local main is ahead of origin/main with unpushed commit(s) ${divergence.ahead.map(short).join(', ')}`
        : 'Local main is not ahead of origin/main';
      throw new UnauthorizedCommitError(
        ahead +
          (expected.length
            ? `; only this queue's own commit(s) ${expected.map(short).join(', ')} may be published`
            : '; push or remove them before running'),
      );
    }
  }

  /** Pushes exactly `commits` (origin/main..main must equal them) and nothing else. */
  private async publish(repositoryPath: string, commits: string[]): Promise<void> {
    const divergence = await getRemoteDivergence(repositoryPath);
    if (!divergence.hasRemote) {
      throw new FinalizeStepError(
        `No origin remote; unpushed commit(s) ${commits.map(short).join(', ')}`,
        'GIT_PUSH_FAILED',
      );
    }
    if (divergence.behind > 0) {
      throw new RemoteDivergedError(
        `Refusing to push: local main is ${divergence.behind} commit(s) behind origin/main`,
      );
    }
    if (divergence.ahead.join(' ') !== commits.join(' ')) {
      throw new UnauthorizedCommitError(
        `Refusing to push: origin/main..main is [${divergence.ahead.map(short).join(', ')}]` +
          ` (behind ${divergence.behind}), but only the task's own commit(s)` +
          ` [${commits.map(short).join(', ')}] may be published`,
      );
    }
    // Push the verified SHA, not the branch name, so a commit landing after the check stays local.
    const pushed = await pushBranch(repositoryPath, { source: commits[commits.length - 1] });
    if (!pushed.success) {
      throw new FinalizeStepError(
        `Git push failed after ${pushed.attempts} attempt(s); unpushed commit(s) ${commits.map(short).join(', ')}` +
          ` stay local and the next queue run pushes them without a new commit: ${pushed.error}`,
        'GIT_PUSH_FAILED',
      );
    }
  }

  /** Resumes a push that failed on an earlier run, before any task is dispatched. */
  private async publishPendingCommits(repositoryPath: string): Promise<void> {
    const pending = this.unpublishedCommits(repositoryPath);
    if (pending.length === 0) return;
    const progress = this.finalizeProgress.get(repositoryPath)!;
    await this.publish(repositoryPath, pending);
    if (progress.doneCommitSha) {
      this.finalizeProgress.delete(repositoryPath);
    } else {
      progress.taskPushed = true;
    }
  }

  private async finalize(
    taskFilePath: string,
    repositoryPath: string,
    href: string,
  ): Promise<string | undefined> {
    await this.assertProjectStillRegistered(repositoryPath);
    if (this.options.finalize) {
      await this.options.finalize(taskFilePath, repositoryPath);
      return undefined;
    }
    let progress = this.finalizeProgress.get(repositoryPath);
    if (progress && progress.taskFilePath !== taskFilePath) {
      throw new UnauthorizedCommitError(
        `Unfinished finalize commits belong to another task: ${progress.taskFilePath}`,
      );
    }
    if (!progress?.taskCommitSha) {
      await this.assertRemoteState(repositoryPath, true);
      const verification = await runFinalizeVerification({
        taskFilePath,
        workingDirectory: repositoryPath,
      });
      if (!verification.success) {
        throw new FinalizeStepError(
          verification.message,
          verification.haltReason ?? 'VERIFICATION_TEST_FAILED',
        );
      }
      await this.assertProjectStillRegistered(repositoryPath);
      const files = await this.validateDirtyBundle(taskFilePath, repositoryPath);
      if (files.length === 0) {
        throw new FinalizeStepError(
          'QA report has no uncommitted bundle to commit; if its task commit was already' +
            ' published, mark the report Done by hand',
          'NOTHING_TO_COMMIT',
        );
      }
      const committed = await executeAtomicCommitAndPush({
        taskFilePath,
        workingDirectory: repositoryPath,
        files,
        skipPush: true,
      });
      if (!committed.success || !committed.commitSha) {
        throw new FinalizeStepError(committed.message, committed.haltReason ?? 'GIT_COMMIT_FAILED');
      }
      progress = { taskFilePath, taskCommitSha: committed.commitSha, taskPushed: false };
      this.finalizeProgress.set(repositoryPath, progress);
    }
    if (!progress.taskPushed) {
      await this.publish(repositoryPath, [progress.taskCommitSha!]);
      progress.taskPushed = true;
    }
    try {
      await this.assertProjectStillRegistered(repositoryPath);
      await this.assertTaskFileStillContained(repositoryPath, href, taskFilePath);
      await assertSafeGit(repositoryPath, true);
      await this.assertDoneDocumentsContained(taskFilePath, repositoryPath);
    } catch (error) {
      throw new UnsafeBundleError(
        `Post-push repository safety check failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const done = await mutatePostPushDone({
      taskFilePath,
      workingDirectory: repositoryPath,
      multiplexer: this.options.multiplexer,
      skipPush: true,
    });
    if (!done.success) {
      // The Done edits never reached a commit: restore them so the report stays QA and the next
      // run retries only the Done step, instead of reading an unpublished Done as complete.
      if (done.updatedFiles.length > 0) {
        await execGit(['checkout', 'HEAD', '--', ...done.updatedFiles], { cwd: repositoryPath });
      }
      throw new FinalizeStepError(
        `${done.message} (Done edits restored; the task commit ${short(progress.taskCommitSha!)} is published and the next run retries the Done step)`,
        done.haltReason ?? 'GIT_COMMIT_FAILED',
      );
    }
    if (done.commitSha) {
      progress.doneCommitSha = done.commitSha;
      await this.publish(repositoryPath, [done.commitSha]);
    }
    this.finalizeProgress.delete(repositoryPath);
    return readHead(repositoryPath);
  }

  private async validateDirtyBundle(
    taskFilePath: string,
    repositoryPath: string,
  ): Promise<string[]> {
    const taskRelative = path.relative(repositoryPath, taskFilePath).replaceAll(path.sep, '/');
    const writeupPath = resolveCompanionWriteupPath(taskFilePath, repositoryPath);
    const writeupRelative = path.relative(repositoryPath, writeupPath).replaceAll(path.sep, '/');
    await this.assertDoneDocumentsContained(taskFilePath, repositoryPath);
    const allowed = new Set([taskRelative, writeupRelative]);
    const addFilePath = (candidate: string) => {
      const normalized = candidate.trim().replaceAll('\\', '/');
      if (normalized && !path.isAbsolute(normalized) && !normalized.split('/').includes('..')) {
        allowed.add(normalized);
      }
    };
    try {
      const writeup = await fs.readFile(writeupPath, 'utf8');
      for (const match of writeup.matchAll(/<span class="file">([^<]+)<\/span>/g)) {
        addFilePath(match[1]);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const dirty = new Set(
      (await getWorkingTreeStatus(repositoryPath)).dirtyFiles.map((file) => file.path),
    );
    for (const args of [
      ['diff', '--cached', '--name-only', '--no-renames', '-z'],
      ['diff', '--name-only', '--no-renames', '-z'],
    ]) {
      const { stdout } = await execGit(args, { cwd: repositoryPath });
      for (const file of stdout.split('\0')) {
        if (file) dirty.add(file);
      }
    }
    const foreign = [...dirty].filter((file) => !allowed.has(file));
    if (foreign.length > 0) {
      throw new UnsafeBundleError(
        `Foreign working-tree changes outside the active task bundle: ${foreign.join(', ')}`,
      );
    }
    return [...dirty];
  }

  /** The writeup and catalog hub are read and rewritten at finalize; neither may escape the repository. */
  private async assertDoneDocumentsContained(
    taskFilePath: string,
    repositoryPath: string,
  ): Promise<void> {
    try {
      for (const file of [
        resolveCompanionWriteupPath(taskFilePath, repositoryPath),
        path.join(repositoryPath, 'docs', 'tasks', 'index.html'),
      ]) {
        await assertRepositoryFileContained(repositoryPath, file);
      }
    } catch (error) {
      throw new UnsafeBundleError(
        `Task document containment failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private halt(message: string, reason: string, taskId?: string): void {
    if (this.status.state === 'halted') return;
    this.status.state = 'halted';
    this.status.message = message;
    this.options.haltSupervisor.triggerHalt({ message, reason, taskId });
  }
}
