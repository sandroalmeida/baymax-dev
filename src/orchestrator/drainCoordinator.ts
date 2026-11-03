import { ClaudeConnectionRegistry, supervisedClaudeAuth } from '../supervisor/claudeConnections.js';
import type { ClaudeConnectionBinding } from '../types/claudeConnection.js';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseManager } from '../db/connection.js';
import { ProjectStore, currentReferenceRepositories } from '../db/projects.js';
import type { ProjectRecord } from '../db/types.js';
import { PipelineStore } from '../db/pipelines.js';
import { QueueStore, type QueueItemRecord } from '../db/queue.js';
import { DrainRunStore, type DrainRunResolution } from '../db/drainRuns.js';
import { ExecutionStore, type ExecutionRecord } from '../db/executions.js';
import { SkillStore } from '../db/skills.js';
import { getAgentsHomeDir, getTranscriptsDir } from '../db/paths.js';
import { HomeLabServerStore } from '../db/homeLabServers.js';
import { HomeLabSlots } from './homeLabSlots.js';
import { parseStageParameters } from './stageParameters.js';
import {
  effectiveHomeLabEndpoint,
  homeLabEndpointsMatch,
  normalizeEndpointUrl,
} from '../types/homeLabRoute.js';
import { execGit, findGitRoot, assertMainBranch, getRemoteDivergence } from '../catalog/git.js';
import { getWorkingTreeStatus } from '../catalog/cleanliness.js';
import {
  changedFingerprintPaths,
  computeReviewFingerprintDetail,
  type ReviewFingerprintDetail,
} from '../catalog/reviewFingerprint.js';
import { updateStatusBadge } from '../catalog/mutator.js';
import { assertHomeLabPipelineAvailable } from '../supervisor/homelabProbe.js';
import type { HomeLabProbeOptions } from '../supervisor/types.js';
import type { HarnessAdapter, HarnessExecutionResult } from '../supervisor/types.js';
import type { HarnessEvent, HarnessUsage } from '../supervisor/events.js';
import {
  TranscriptWriter,
  isInsideRepository,
  type TranscriptPayload,
  type TranscriptStream,
} from './transcript.js';
import type { HarnessKind } from '../types/index.js';
import { stageSkill } from '../types/phaseSkills.js';
import { unalignedMessage, unalignedStages, type UnalignedStage } from '../skills/startCheck.js';
import {
  readOnlyMessage,
  readOnlyStages,
  type CheckedPipeline,
  type ReadOnlyStage,
} from './writeModeCheck.js';
import { recordExecutionCost, roundCost } from '../cost/ledger.js';
import { CostLedgerStore } from '../db/costLedger.js';
import { estimateTokenUsage, parseTokenUsage, tokenUsageFromEvents } from '../cost/tokenParser.js';
import { ProcessSupervisor } from '../supervisor/supervisor.js';
import {
  HarnessCompatibilityChecker,
  replyCommand,
  unsupportedReplyReason,
} from '../supervisor/compatibility.js';
import { runRefinementPhase, resolveHarnessAdapter } from './phases/refine.js';
import { runImplementationPhase } from './phases/implement.js';
import { runReviewPhase } from './phases/review.js';
import { runReworkPhase } from './phases/rework.js';
import { isReplyableHalt, runReplyPhase } from './phases/reply.js';
import { isBudgetLimitHalt } from './usageLimit.js';
import { runFinalizeVerification } from './phases/finalize.js';
import { resolveCompanionWriteupPath } from './phases/finalize.js';
import { PUSH_TIMEOUT_ADVICE, executeAtomicCommitAndPush, pushBranch } from './gitCommit.js';
import { mutatePostPushDone } from './doneMutator.js';
import { isCatalogPage } from './catalogTallies.js';
import {
  DrainStateMachine,
  evaluateTaskContent,
  extractClarificationQuestions,
  readStatusBadge,
} from './stateMachine.js';
import { applyClarification, buildClarificationMessage } from './clarification.js';
import {
  agentHaltFields,
  isReportHalt,
  parseOutcomeReport,
  type OutcomeReport,
} from './outcomeReport.js';
import {
  applyHumanApproval,
  applyHumanApprovalToWriteup,
  isHumanApprovableHalt,
} from './humanApproval.js';
import { extractReviewVerdictHeadings } from './reviewHeadings.js';
import { evaluateReportReviewGate, verdictCriteria } from './evaluator.js';
import { assertRepositoryFileContained, resolveRepositoryTaskRoot } from './repository.js';
import type {
  DrainPhase,
  HaltEvent,
  HaltEventPayload,
  HaltResolutionAction,
  PipelineStageConfig,
} from './types.js';
import { HaltSupervisor } from './haltSupervisor.js';
import type { TerminalFrame } from '../server/types.js';
import type { TerminalMultiplexer } from '../server/ws/terminal.js';

type HarnessPhase = Exclude<DrainPhase, 'finalize'>;

/**
 * One execution's output: each line is saved to the transcript, then sent as a frame carrying the
 * execution ID and the line's sequence number.
 */
interface ExecutionOutput {
  stdout(chunk: string): void;
  stderr(chunk: string): void;
  event(event: HarnessEvent): void;
  close(): void;
}

/** What an adapter said about a run's token usage; the phase runners do not carry it. */
interface ReportedUsage {
  usage?: HarnessUsage;
  renderedFromEvents?: boolean;
  billingMode?: ClaudeConnectionBinding['billingMode'];
  reportedApiCostUsd?: number;
}

export interface DrainRunStatus {
  runId: string | null;
  state: 'idle' | 'running' | 'paused' | 'halted' | 'completed' | 'aborted';
  projectId: string | null;
  repositoryPath: string | null;
  taskId: string | null;
  phase: DrainPhase | null;
  completedTasks: number;
  message: string | null;
  /** Queue task IDs the operator skipped in this run; the run never dispatches them again. */
  skippedTaskIds: string[];
  /** Reason of the halt holding the run, when it is halted. */
  haltReason: string | null;
  /** Set while the run's next phase waits for a free slot on its home-lab server. */
  waitingFor?: string | null;
}

export interface DrainCoordinatorOptions {
  db: DatabaseManager;
  /**
   * The run's own halt supervisor. Unset, the coordinator makes one on its multiplexer: a halt of
   * this run then holds no other coordinator's run.
   */
  haltSupervisor?: HaltSupervisor;
  multiplexer?: TerminalMultiplexer;
  /** Builds a phase's adapter; it must spawn through `supervisor` so abort and stop reach it. */
  adapterFactory?: (
    phase: HarnessPhase,
    stage: PipelineStageConfig,
    supervisor: ProcessSupervisor,
  ) => HarnessAdapter;
  /** Local route check before task start; fixtures with an adapterFactory opt in explicitly. */
  homeLabProbe?: HomeLabProbeOptions | null;
  /**
   * The home-lab slots every run of the daemon shares. Unset, the coordinator counts its own, so a
   * caller's single coordinator still waits on a busy server.
   */
  homeLabSlots?: HomeLabSlots;
  /** Trusted connections; fake adapter tests opt in explicitly. */
  claudeConnections?: ClaudeConnectionRegistry | null;
  finalize?: (taskFilePath: string, repositoryPath: string) => Promise<void>;
  /**
   * Checks each queued pipeline's CLIs before a start. Defaults to a `--help`-based checker, and
   * to none when `adapterFactory` supplies the harnesses (tests).
   */
  compatibility?: HarnessCompatibilityChecker | null;
  /**
   * Checks, before a start and before a halted run goes on, that each stage's skill is installed
   * for the stage's agent as Baymax stores it. `homeDir` is the home the agents' folders are
   * under; `getAgentsHomeDir()` when left out. Defaults to on, and to off (as `null` sets it)
   * when `adapterFactory` supplies the harnesses (tests), which read no installed skill.
   */
  skillAlignment?: { homeDir?: string } | null;
  /**
   * Checks, before a start and before a halted run goes on, that each stage can write in a
   * headless run (`readOnlyStages`). Defaults to on, and to off when `adapterFactory` supplies
   * the harnesses (tests), whose stand-ins have no CLI default to refuse a write.
   */
  writeModeCheck?: boolean;
  /**
   * Where execution transcripts are written. Defaults to `transcripts/` beside the database
   * file; with an in-memory database nothing is written unless a directory is given here.
   */
  transcriptsDir?: string;
}

export class DrainStartError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
    /** For a start refused over skills: the stages whose skill is not aligned. */
    readonly skills?: UnalignedStage[],
    /** For a start refused over modes: the stages that cannot write headless. */
    readonly stages?: ReadOnlyStage[],
  ) {
    super(message);
  }
}

/** An operator resolution the run cannot apply; carries the HTTP status to answer with. */
export class DrainResolveError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
    /** For a resolution refused over skills: the stages whose skill is not aligned. */
    readonly skills?: UnalignedStage[],
    /** For a resolution refused over modes: the stages that cannot write headless. */
    readonly stages?: ReadOnlyStage[],
  ) {
    super(message);
  }
}

/**
 * A session cannot be continued. The message is what a reply is refused with; `why` says the same
 * to a clarify, which is not refused and goes on in a new session.
 */
class SessionUnavailableError extends DrainResolveError {
  constructor(
    message: string,
    readonly why: string,
    /** Set when the check that failed is a task ahead in the queue: the run takes that one first. */
    readonly runsFirst = false,
  ) {
    super(message, 409);
  }
}

export interface DrainResolveInput {
  action: HaltResolutionAction;
  taskId?: string;
  note?: string;
  answers?: string[];
  /** The text of a `reply`: the next message of the halted agent's session. */
  reply?: string;
}

/** The session a turn continues, and what that session ran with. */
interface ContinuedSession {
  /** The execution whose session is continued. */
  continued: ExecutionRecord & { sessionId: string };
  phase: HarnessPhase;
  /** That execution's own harness, model, effort and sandbox, with its stage's parameters. */
  stageConfig: PipelineStageConfig;
}

/**
 * A message for a halted agent's own session, held until the run reaches its task: a reply the
 * operator sent, or the answers of a clarification.
 */
interface PendingReply extends ContinuedSession {
  taskId: string;
  text: string;
  /** The budget for this turn, when the operator raised it. It replaces the connection's. */
  maxBudgetUsd?: number;
}

/** What a halt on the budget limit shows: the limit, and the task's spend over all its runs. */
export interface HaltBudget {
  limitUsd: number;
  taskSpentUsd: number;
}

/** A retry's note, held until the run starts the next harness phase of the task it was given for. */
interface PendingNote {
  taskId: string;
  text: string;
}

export interface DrainResolveOutcome {
  action: HaltResolutionAction;
  message: string;
  previousHalt: HaltEvent | null;
  status: DrainRunStatus;
  /**
   * On a `clarify` only: `continued` when the answers go to the refine session that asked, `new`
   * when the task goes on in a new session.
   */
  session?: 'continued' | 'new';
}

class UnsafeBundleError extends Error {}

/** An abort or daemon stop arrived; finalize stops before its next Git step. */
class InterruptedError extends Error {}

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
 * Persisted in `finalize_progress`, so the record survives a daemon restart.
 */
interface FinalizeProgress {
  taskFilePath: string;
  taskCommitSha?: string;
  taskPushed: boolean;
  /** Set once the Done docs commit exists locally; cleared with the whole record once pushed. */
  doneCommitSha?: string;
}

const short = (sha: string) => sha.slice(0, 7);

/** Pipeline stage harness names, as the token parser and rate cards know them. */
export function toHarnessKind(harness: string): HarnessKind {
  const name = harness.toLowerCase();
  if (name === 'claude' || name === 'claude-code') return 'claude';
  if (name === 'opencode' || name === 'homelab') return 'opencode';
  if (name === 'agy') return 'agy';
  return 'codex';
}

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

/** A commit alone is not enough: a resume also refuses local commits origin does not have. */
const CLEAR_WORKING_TREE_ADVICE =
  'Commit and push these files, or remove them from the working tree, then try again.';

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
      throw new Error(
        `Git working tree has uncommitted changes: ${files.join(', ')}. ${CLEAR_WORKING_TREE_ADVICE}`,
      );
    }
  }
}

export class DrainCoordinator {
  private status: Omit<DrainRunStatus, 'haltReason'> = {
    runId: null,
    state: 'idle',
    projectId: null,
    repositoryPath: null,
    taskId: null,
    phase: null,
    completedTasks: 0,
    message: null,
    skippedTaskIds: [],
  };
  private pending: Promise<void> | null = null;
  private starting = false;
  /** The project `start()` is checking, before the run holds it in its status. */
  private startingProjectId: string | null = null;
  private resolving = false;
  private readonly finalizeProgress = new Map<string, FinalizeProgress>();
  private haltEvent: HaltEvent | null = null;
  private resolutions: DrainRunResolution[] = [];
  /**
   * Set by a `reply`, or by a `clarify` that continues the refine session, and taken by the run
   * when it reaches that task.
   */
  private pendingReply: PendingReply | null = null;
  /** Set by a `retry` that has a note, and taken by the first harness phase of that task. */
  private pendingNote: PendingNote | null = null;
  /** The queue item the run is working on, from its selection until it completes. */
  private activeQueueId: string | null = null;
  /** Queue items whose per-task checks passed in this daemon: at the start, or before dispatch. */
  private preflighted = new Set<string>();
  /** Set while an abort or a daemon stop is taking the run down; the loop exits at its next check. */
  private interruption: 'abort' | 'shutdown' | null = null;
  /** Aborted with every interruption: kills in-flight fetches and pushes. */
  private interruptController = new AbortController();
  /** Set once the daemon is stopping; no run may start or resume after it. */
  private stopped = false;
  /** Every harness process the coordinator launches runs under this supervisor. */
  readonly processSupervisor = new ProcessSupervisor();
  /** Why the run's next phase has not started yet: it waits for a home-lab slot. */
  private waitingFor: string | null = null;
  private readonly homeLabSlots: HomeLabSlots;

  /** The halt supervisor of this coordinator's runs: their halts and halt history. */
  readonly haltSupervisor: HaltSupervisor;

  constructor(private readonly options: DrainCoordinatorOptions) {
    this.haltSupervisor =
      options.haltSupervisor ?? new HaltSupervisor({ multiplexer: options.multiplexer });
    this.homeLabSlots = options.homeLabSlots ?? new HomeLabSlots();
    // A harness spawned in the gap between the loop's last check and an interruption is killed
    // as soon as it appears, so abort and stop never wait on it.
    this.processSupervisor.on('spawn', (info: { kill: (signal?: NodeJS.Signals) => boolean }) => {
      if (this.interruption || this.stopped) info.kill('SIGKILL');
    });
  }

  private beginInterruption(kind: 'abort' | 'shutdown'): void {
    this.interruption = kind;
    this.interruptController.abort();
    // A paused loop is waiting for resume; wake it so it sees the interruption and exits.
    this.wakePausedLoop();
  }

  private endInterruption(): void {
    this.interruption = null;
    this.interruptController = new AbortController();
  }

  private throwIfInterrupted(): void {
    if (this.interruption)
      throw new InterruptedError(`Queue run interrupted (${this.interruption})`);
  }

  get isRunning(): boolean {
    return this.starting || this.isActive();
  }

  /**
   * The queue item a running or paused run is working on. The queue routes keep it in place:
   * the rest of the running queue may change, and the run reads it again for each next task.
   */
  get activeQueueItemId(): string | null {
    return this.isActive() ? this.activeQueueId : null;
  }

  /** The project whose queue is running or paused, or being started; null otherwise. */
  get runningProjectId(): string | null {
    if (this.isActive()) return this.status.projectId;
    return this.starting ? this.startingProjectId : null;
  }

  getStatus(): DrainRunStatus {
    return {
      ...this.status,
      skippedTaskIds: [...this.status.skippedTaskIds],
      haltReason:
        this.status.state === 'halted' && this.haltEvent ? String(this.haltEvent.reason) : null,
      waitingFor: this.isActive() ? this.waitingFor : null,
    };
  }

  private get runs(): DrainRunStore {
    return new DrainRunStore(this.options.db.getDatabase());
  }

  /** The project and run every frame of this run carries; nothing when no run is known. */
  private runFields(): { projectId?: string; runId?: string } {
    const { projectId, runId } = this.status;
    return { ...(projectId ? { projectId } : {}), ...(runId ? { runId } : {}) };
  }

  /** Broadcasts a frame of this run, naming its project and run. */
  private broadcast<T = unknown>(frame: TerminalFrame<T>): void {
    this.options.multiplexer?.broadcast<T>({ ...frame, ...this.runFields() });
  }

  /**
   * The broadcaster handed to the steps a run calls (Done marking, the cost ledger); none when
   * the coordinator has no multiplexer, as before.
   */
  private runBroadcaster():
    { broadcast: <T = unknown>(frame: TerminalFrame<T>) => number } | undefined {
    const multiplexer = this.options.multiplexer;
    if (!multiplexer) return undefined;
    return {
      broadcast: <T = unknown>(frame: TerminalFrame<T>) =>
        multiplexer.broadcast<T>({ ...frame, ...this.runFields() }),
    };
  }

  /** Writes the run position so a halt, a skip or an operator action survives a restart. */
  private persist(): void {
    const { runId, projectId, repositoryPath } = this.status;
    if (!runId || !projectId || !repositoryPath || this.status.state === 'idle') return;
    this.runs.save({
      id: runId,
      projectId,
      repositoryPath,
      state: this.status.state,
      taskId: this.status.taskId,
      phase: this.status.phase,
      completedTasks: this.status.completedTasks,
      message: this.status.message,
      halt: this.haltEvent ? { ...this.haltEvent } : null,
      skipped: [...this.status.skippedTaskIds],
      resolutions: [...this.resolutions],
    });
  }

  private setFinalizeProgress(repositoryPath: string, progress: FinalizeProgress | null): void {
    if (progress) this.finalizeProgress.set(repositoryPath, progress);
    else this.finalizeProgress.delete(repositoryPath);
    this.runs.saveFinalizeProgress(repositoryPath, progress);
  }

  /**
   * Reads the finalize commits recorded as not yet pushed, by repository. A coordinator made after
   * start-up reads them too, so its first start pushes what an earlier daemon left unpushed.
   */
  loadFinalizeProgress(): void {
    for (const { repositoryPath, progress } of this.runs.listFinalizeProgress()) {
      this.finalizeProgress.set(repositoryPath, progress as FinalizeProgress);
    }
  }

  /**
   * Restores the last run at daemon startup: of one project when it is named, else of any. A run
   * left `running` means the daemon died mid-phase; it comes back halted (`DAEMON_STOPPED`) so
   * nothing resumes without an operator action.
   */
  restore(projectId?: string): void {
    // A record still running belongs to a daemon that died mid-phase.
    this.writeExecution('restart', (store) => store.markInterrupted());
    this.loadFinalizeProgress();
    const run = projectId ? this.runs.latestForProject(projectId) : this.runs.latest();
    if (!run) return;
    this.status = {
      runId: run.id,
      state: run.state,
      projectId: run.projectId,
      repositoryPath: run.repositoryPath,
      taskId: run.taskId,
      phase: run.phase as DrainPhase | null,
      completedTasks: run.completedTasks,
      message: run.message,
      skippedTaskIds: [...run.skipped],
    };
    this.resolutions = [...run.resolutions];
    this.haltEvent = (run.halt as HaltEvent | null) ?? null;
    if (run.state === 'running' || run.state === 'paused') {
      this.status.state = 'halted';
      this.haltEvent = {
        reason: 'DAEMON_STOPPED',
        message: `The daemon stopped during ${run.phase ?? 'a phase'}${run.taskId ? ` of task ${run.taskId}` : ''}; resolve to resume`,
        taskId: run.taskId ?? undefined,
        timestamp: new Date().toISOString(),
      };
      this.status.message = this.haltEvent.message;
      this.persist();
    }
    if (this.status.state === 'halted' && this.haltEvent) {
      // A halt recorded before halts named their run takes the run from the restored status.
      this.haltEvent = { ...this.runFields(), ...this.haltEvent };
      // Keeps the original halt time; the event is the one recorded before the restart.
      this.haltSupervisor.triggerHalt(this.haltEvent);
    }
  }

  /** The pipelines these tasks run on, each once. */
  private pipelinesOf(items: QueueItemRecord[]) {
    return this.checkedPipelinesOf(items).map(({ pipeline }) => pipeline);
  }

  /** The pipelines these tasks run on, each started task's copy named with the task. */
  private checkedPipelinesOf(items: QueueItemRecord[]): CheckedPipeline[] {
    const store = new PipelineStore(this.options.db.getDatabase());
    // A started task runs on its snapshot, so that is what gets checked; others on the live pipeline.
    const live = [
      ...new Set(
        items.filter((item) => !item.pipelineSnapshot).map((item) => item.assignedPipeline),
      ),
    ]
      .map((id) => store.getPipeline(id))
      .filter((pipeline): pipeline is NonNullable<typeof pipeline> => Boolean(pipeline))
      .map((pipeline) => ({ pipeline }));
    const snapshots = items.flatMap((item) =>
      item.pipelineSnapshot ? [{ pipeline: item.pipelineSnapshot, task: item.id }] : [],
    );
    return [...live, ...snapshots];
  }

  /**
   * The stages of these tasks' pipelines that cannot write headless. None when the check is off.
   * A stage with no mode is never given one here: picking a permission is the owner's choice.
   */
  private readOnlyStages(items: QueueItemRecord[]): ReadOnlyStage[] {
    return this.writeCheck() ? readOnlyStages(this.checkedPipelinesOf(items)) : [];
  }

  /** Whether the write-mode check is on: told nothing, the daemon checks; test adapters do not. */
  private writeCheck(): boolean {
    return this.options.writeModeCheck ?? !this.options.adapterFactory;
  }

  /**
   * Where the skill check looks, or null when it is off. Told nothing, the daemon checks, under
   * the agents' home; a coordinator on test adapters does not.
   */
  private skillCheck(): { homeDir?: string } | null {
    return this.options.skillAlignment === undefined
      ? this.options.adapterFactory
        ? null
        : {}
      : this.options.skillAlignment;
  }

  /**
   * The stages of these tasks' pipelines whose skill is not installed as Baymax stores it. Files
   * are read and nothing is written: installing is the owner's action. None when the check is off.
   */
  private async unalignedSkills(items: QueueItemRecord[]): Promise<UnalignedStage[]> {
    const setting = this.skillCheck();
    if (!setting) return [];
    return unalignedStages(
      this.pipelinesOf(items),
      new SkillStore(this.options.db.getDatabase()),
      setting.homeDir ?? getAgentsHomeDir(),
    );
  }

  /**
   * Refuses to set a halted run going again on a skill that is not aligned, or on a stage that
   * cannot write headless. The tasks checked are the ones the run will still take: not a finished
   * one, and not a skipped one. A task whose report cannot be read is left to the run, which halts
   * on it as it always did.
   */
  private async assertStagesReadyToResume(
    items: QueueItemRecord[],
    repositoryPath: string,
    skipped: string[],
  ): Promise<void> {
    // Off: the queue is not walked, and a resume answers as it did before there were checks.
    if (!this.skillCheck() && !this.writeCheck()) return;
    let unaligned: UnalignedStage[];
    let readOnly: ReadOnlyStage[];
    try {
      const remaining: QueueItemRecord[] = [];
      for (const item of items) {
        if (skipped.includes(item.id)) continue;
        let finished: boolean;
        try {
          const taskFile = await resolveTaskFile(repositoryPath, item.href);
          finished = (await new DrainStateMachine().evaluateFile(taskFile)).action === 'complete';
        } catch {
          continue;
        }
        if (!finished) remaining.push(item);
      }
      unaligned = await this.unalignedSkills(remaining);
      readOnly = this.readOnlyStages(remaining);
    } catch (error) {
      throw new DrainResolveError(
        `Resume preflight failed: ${error instanceof Error ? error.message : String(error)}`,
        409,
      );
    }
    if (unaligned.length > 0) {
      throw new DrainResolveError(
        `Resume preflight failed: ${unalignedMessage(unaligned)}`,
        409,
        unaligned,
      );
    }
    if (readOnly.length > 0) {
      throw new DrainResolveError(
        `Resume preflight failed: ${readOnlyMessage(readOnly)}`,
        409,
        undefined,
        readOnly,
      );
    }
  }

  /** Refuses a start whose pipelines would invoke a missing CLI or a flag it rejects. */
  private async assertHarnessesCompatible(items: QueueItemRecord[]): Promise<void> {
    const checker = this.compatibilityChecker();
    if (!checker) return;
    const pipelines = this.pipelinesOf(items);
    const issues = await checker.checkPipelines(pipelines);
    if (issues.length > 0) {
      throw new Error(
        `Harness preflight failed: ${issues.map((issue) => issue.message).join('; ')}`,
      );
    }
  }

  private defaultChecker: HarnessCompatibilityChecker | null = null;

  /** The checker for the installed CLIs; none when test adapters stand in for them. */
  private compatibilityChecker(): HarnessCompatibilityChecker | null {
    return this.options.compatibility === undefined
      ? this.options.adapterFactory
        ? null
        : (this.defaultChecker ??= new HarnessCompatibilityChecker())
      : this.options.compatibility;
  }

  /** The harness phases and reply turns that have started and not yet ended. */
  private harnessesRunning = 0;

  /**
   * Whether an agent is at work now. The run's state does not say: a pause is recorded at once,
   * while the phase that is running goes on to its end.
   */
  isHarnessRunning(): boolean {
    return this.harnessesRunning > 0;
  }

  /** Running, or paused between phases: either way the run owns the repository. */
  private isActive(): boolean {
    return this.status.state === 'running' || this.status.state === 'paused';
  }

  /**
   * Pauses the run at its next phase boundary: the phase already running finishes, and nothing is
   * killed. The loop then waits until `resume()`, an abort, or a daemon stop.
   */
  pause(): DrainRunStatus {
    if (this.status.state !== 'running') {
      throw new DrainResolveError('No running queue run to pause', 409);
    }
    this.status.state = 'paused';
    this.persist();
    return this.getStatus();
  }

  resume(): DrainRunStatus {
    if (this.status.state !== 'paused') {
      throw new DrainResolveError('No paused queue run to resume', 409);
    }
    this.status.state = 'running';
    this.persist();
    this.wakePausedLoop();
    return this.getStatus();
  }

  private pausedWaiter: (() => void) | null = null;

  private wakePausedLoop(): void {
    const wake = this.pausedWaiter;
    this.pausedWaiter = null;
    wake?.();
  }

  /** Holds the loop at a phase boundary while the run is paused; true when it actually waited. */
  private async waitWhilePaused(): Promise<boolean> {
    let waited = false;
    while (this.status.state === 'paused' && !this.interruption) {
      waited = true;
      await new Promise<void>((resolve) => (this.pausedWaiter = resolve));
    }
    return waited;
  }

  /**
   * Stops the run for a daemon shutdown: no new phase, the harness group killed, the run left
   * halted on disk so a restart can resume it. Returns once no further Git mutation can happen.
   */
  async shutdown(): Promise<void> {
    this.stopped = true;
    // A start or resolve still in its preflight must not launch a run once the daemon stops.
    this.interruptController.abort();
    while (this.starting || this.resolving) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    if (this.isActive()) {
      this.beginInterruption('shutdown');
      await this.processSupervisor.cancelAll({ signal: 'SIGTERM', gracePeriodMs: 2_000 });
      await this.pending;
      this.status.state = 'halted';
      this.haltEvent = {
        reason: 'DAEMON_STOPPED',
        message: `The daemon stopped during ${this.status.phase ?? 'a phase'}${this.status.taskId ? ` of task ${this.status.taskId}` : ''}; resolve to resume`,
        taskId: this.status.taskId ?? undefined,
        timestamp: new Date().toISOString(),
      };
      this.status.message = this.haltEvent.message;
      this.persist();
    }
    this.processSupervisor.destroy();
  }

  /**
   * Applies an operator's halt resolution to the run. The action is recorded before the run
   * advances; anything the run cannot apply is refused with a DrainResolveError.
   */
  async resolve(input: DrainResolveInput): Promise<DrainResolveOutcome> {
    if (this.stopped) throw new DrainResolveError('The daemon is stopping', 503);
    if (this.resolving || this.starting) {
      throw new DrainResolveError('Another resolution is in progress', 409);
    }
    this.resolving = true;
    try {
      if (input.action === 'abort') return await this.abort(input);
      const supervisor = this.haltSupervisor;
      if (this.status.state !== 'halted') {
        throw new DrainResolveError(
          supervisor.isHalted
            ? 'The halt was not raised by a queue run; there is no run to resume'
            : 'No halted queue run to resolve',
          409,
        );
      }
      await this.pending;
      const haltedTaskId = this.status.taskId;
      if (input.taskId && haltedTaskId && input.taskId !== haltedTaskId) {
        throw new DrainResolveError(`The halted task is ${haltedTaskId}, not ${input.taskId}`, 409);
      }
      const repositoryPath = this.status.repositoryPath!;
      const items = new QueueStore(this.options.db.getDatabase()).list(this.status.projectId!);
      const item = haltedTaskId ? items.find((candidate) => candidate.id === haltedTaskId) : null;
      if (haltedTaskId && !item) {
        throw new DrainResolveError(`Halted task ${haltedTaskId} is no longer queued`, 409);
      }
      const taskFilePath = item ? await resolveTaskFile(repositoryPath, item.href) : null;
      if (input.action === 'skip' && !haltedTaskId) {
        throw new DrainResolveError(
          'This halt is not tied to a task; there is nothing to skip',
          409,
        );
      }
      if (input.action === 'clarify') {
        if (this.haltEvent?.reason !== 'NEEDS_CLARIFICATION' || !taskFilePath) {
          throw new DrainResolveError('Only a clarification halt accepts answers', 409);
        }
        const questions = this.haltEvent.clarificationQuestions ?? [];
        if (
          !input.answers ||
          input.answers.length === 0 ||
          (questions.length > 0 && input.answers.length !== questions.length) ||
          input.answers.some((answer) => answer.trim() === '')
        ) {
          throw new DrainResolveError(
            'Clarification needs a non-empty answer for each question',
            400,
          );
        }
        if (input.answers.some((answer) => answer.includes('\0'))) {
          throw new DrainResolveError(
            'An answer cannot hold a NUL character: it cannot be passed to the agent',
            400,
          );
        }
      }
      // One more round is for a task stopped at its round limit, and only it: the grant raises
      // that task's limit, never its pipeline's.
      if (
        input.action === 'extra_round' &&
        (this.haltEvent?.reason !== 'REWORK_CAP_EXCEEDED' || !item)
      ) {
        throw new DrainResolveError(
          'Only a task halted at its review round limit (REWORK_CAP_EXCEEDED) can be given one more round',
          409,
        );
      }
      // A retry's note becomes part of a command argument, which cannot hold a NUL character.
      if (
        (input.action === 'retry' || input.action === 'extra_round') &&
        input.note?.includes('\0')
      ) {
        throw new DrainResolveError(
          'A retry note cannot hold a NUL character: it cannot be passed to the agent',
          400,
        );
      }
      // While the report still asks, a retry would halt again before any phase starts, and the
      // new halt would clear what the operator had typed. A report edited by hand may go on.
      if (
        input.action === 'retry' &&
        taskFilePath &&
        this.haltEvent?.reason === 'NEEDS_CLARIFICATION'
      ) {
        const decision = await new DrainStateMachine().evaluateFile(taskFilePath);
        if (decision.action === 'halt' && decision.reason === 'NEEDS_CLARIFICATION') {
          throw new DrainResolveError(
            'The report still needs clarification, so a retry would halt again at once. Use Submit Answers, or edit the report by hand and then retry.',
            409,
          );
        }
      }

      let approvedTree: ReviewFingerprintDetail | null = null;
      if (input.action === 'approve') {
        if (!isHumanApprovableHalt(this.haltEvent?.reason) || !taskFilePath) {
          throw new DrainResolveError(
            'Only a review halt (rework cap, review gate, a change after review, or an environment limit) can be approved as is',
            409,
          );
        }
        if (!input.note?.trim()) {
          throw new DrainResolveError('Approving as is needs a note giving the reason', 400);
        }
        // Refused before it is recorded: an approval the report cannot carry must leave no trace.
        try {
          applyHumanApproval(await fs.readFile(taskFilePath, 'utf8'), {
            note: input.note.trim(),
            date: new Date().toISOString().slice(0, 10),
          });
        } catch (error) {
          throw new DrainResolveError(
            `The report cannot record an approval: ${error instanceof Error ? error.message : String(error)}`,
            409,
          );
        }
        // The tree approved is the tree as it stands now; finalize compares with it.
        try {
          approvedTree = await this.treeFingerprint(taskFilePath);
        } catch (error) {
          throw new DrainResolveError(
            `The tree to approve cannot be fingerprinted: ${error instanceof Error ? error.message : String(error)}`,
            409,
          );
        }
      }

      // Refused before it is recorded, as an approval is: a reply that cannot be sent leaves no trace.
      const reply =
        input.action === 'reply'
          ? await this.prepareReply(input, item ?? null, repositoryPath, items)
          : input.action === 'add_budget'
            ? await this.prepareBudgetContinuation(item ?? null, repositoryPath, items)
            : null;
      // Decided before anything is written. Either way the clarify is applied: where the refine
      // session that asked cannot be continued, the task goes on in a new one, as it always did.
      const clarification =
        input.action === 'clarify'
          ? await this.prepareClarification(
              input.answers!.map((answer) => answer.trim()),
              item!,
              taskFilePath!,
              repositoryPath,
              items,
            )
          : null;

      // Skip leaves the halted task behind, so its bundle cannot ride along into the next task.
      await this.assertResumable(
        repositoryPath,
        input.action === 'skip' ? null : taskFilePath,
        item ?? null,
      );
      // Before anything is written: a resume that is refused leaves the halt and the report alone.
      await this.assertStagesReadyToResume(items, repositoryPath, [
        ...this.status.skippedTaskIds,
        ...(input.action === 'skip' ? [haltedTaskId!] : []),
      ]);

      const previousHalt = this.haltEvent;
      this.resolutions.push({
        action: input.action,
        taskId: haltedTaskId ?? undefined,
        note: input.note,
        answers: input.answers,
        reply: reply?.text,
        haltReason: previousHalt ? String(previousHalt.reason) : undefined,
        haltTimestamp: previousHalt?.timestamp,
        ...(approvedTree
          ? { fingerprint: approvedTree.fingerprint, fingerprintPaths: approvedTree.paths }
          : {}),
        timestamp: new Date().toISOString(),
      });
      // The audit entry stays even if the stop fence below refuses; run state changes only after it.
      this.persist();
      if (this.stopped) throw new DrainResolveError('The daemon is stopping', 503);

      if (input.action === 'clarify') {
        const content = await fs.readFile(taskFilePath!, 'utf8');
        const answered = applyClarification(
          content,
          input.answers!.map((answer) => answer.trim()),
          new Date().toISOString().slice(0, 10),
        );
        await fs.writeFile(taskFilePath!, answered, 'utf8');
        if (this.stopped) {
          throw new DrainResolveError(
            'The daemon is stopping; the answers were written to the report and a retry resumes with them',
            503,
          );
        }
      }

      if (input.action === 'approve') {
        // The audit entry above is what authorizes the commit; these edits only make it visible.
        const approval = {
          note: input.note!.trim(),
          date: new Date().toISOString().slice(0, 10),
          haltMessage: previousHalt?.message,
        };
        const report = await fs.readFile(taskFilePath!, 'utf8');
        await fs.writeFile(taskFilePath!, applyHumanApproval(report, approval), 'utf8');
        const writeupPath = resolveCompanionWriteupPath(taskFilePath!, repositoryPath);
        try {
          const writeup = await fs.readFile(writeupPath, 'utf8');
          await fs.writeFile(writeupPath, applyHumanApprovalToWriteup(writeup, approval), 'utf8');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        if (this.stopped) {
          throw new DrainResolveError(
            'The daemon is stopping; the approval was written to the report and a retry resumes with it',
            503,
          );
        }
      }

      // Synchronous from here to the launch, so a stop cannot land between the skip and the run.
      if (input.action === 'skip') this.status.skippedTaskIds.push(haltedTaskId!);
      // Enough for exactly one more rework: past the count the halt saw, which can be over the
      // limit when the report shows more failed rounds than were recorded.
      if (input.action === 'extra_round') {
        const failed = previousHalt?.failedRounds ?? 0;
        const limit = previousHalt?.maxReworkRounds ?? failed;
        new QueueStore(this.options.db.getDatabase()).grantExtraReviewRounds(
          item!.queueId,
          Math.max(1, failed - limit + 1),
        );
      }

      const resolution = supervisor.resolve({
        action: input.action,
        taskId: haltedTaskId ?? undefined,
        note: input.note,
        ...this.runFields(),
        ...(clarification
          ? {
              detail: clarification.pending
                ? `continuing the refine session ${clarification.pending.continued.sessionId}.`
                : clarification.runsFirst
                  ? `no session is continued: ${clarification.why}. The run takes that task first.`
                  : `the task goes on in a new session: ${clarification.why}.`,
            }
          : {}),
      });
      this.haltEvent = null;
      this.status.state = 'running';
      this.status.message = null;
      this.pendingReply = reply ?? clarification?.pending ?? null;
      const note =
        input.action === 'retry' || input.action === 'extra_round' ? input.note?.trim() : undefined;
      this.pendingNote = note && haltedTaskId ? { taskId: haltedTaskId, text: note } : null;
      this.persist();
      this.pending = this.run(repositoryPath)
        .catch((error: unknown) => {
          this.halt(error instanceof Error ? error.message : String(error), 'UNEXPECTED_STATUS');
        })
        // A reply the run never took ends with the run: no later resolution may carry it on. A
        // request that is refused while the run goes on leaves it alone.
        .finally(() => {
          if (this.pendingReply) {
            console.error(
              `[baymax] the message for the session of task ${this.pendingReply.taskId} was not sent: the run ended before it reached the task`,
            );
          }
          this.pendingReply = null;
          // A note the run gave to no phase ends with the run too: it stays on the run's record.
          if (this.pendingNote) {
            console.error(
              `[baymax] the retry note for task ${this.pendingNote.taskId} reached no agent: the run ended before it started a phase for the task`,
            );
          }
          this.pendingNote = null;
        });
      return {
        action: input.action,
        message: resolution.message ?? '',
        previousHalt,
        status: this.getStatus(),
        ...(clarification ? { session: clarification.pending ? 'continued' : 'new' } : {}),
      };
    } finally {
      this.resolving = false;
    }
  }

  /**
   * The halt's budget, or null for any other halt and for a run with no limit. Spend comes from
   * the ledger, which holds each run's own part, so it counts every run of the task once.
   */
  budgetOfHalt(halt: HaltEventPayload): HaltBudget | null {
    if (!isBudgetLimitHalt(halt.reason, halt.message) || !halt.executionId) return null;
    const db = this.options.db.getDatabase();
    const execution = new ExecutionStore(db).get(halt.executionId);
    const limitUsd = execution?.connection?.maxBudgetUsd;
    if (!execution || !limitUsd) return null;
    const taskSpentUsd = new CostLedgerStore(db)
      .getByTaskFile(execution.taskFile)
      .filter((entry) => entry.projectId === execution.projectId)
      .reduce((total, entry) => total + entry.totalCostUsd, 0);
    return { limitUsd, taskSpentUsd: roundCost(taskSpentUsd) };
  }

  /**
   * The next turn of the session that stopped on its budget. The CLI counts a session's earlier
   * spend against the budget of a resumed turn, so the turn gets that spend plus one more limit.
   * Null when that session cannot be continued: the run then goes on from the report, and an
   * implementation in progress continues in a new session.
   */
  private async prepareBudgetContinuation(
    item: QueueItemRecord | null,
    repositoryPath: string,
    items: QueueItemRecord[],
  ): Promise<PendingReply | null> {
    const budget = this.haltEvent ? this.budgetOfHalt(this.haltEvent) : null;
    if (!budget || !item) {
      throw new DrainResolveError('Only a halt on the budget limit can have its limit raised', 409);
    }
    try {
      const session = await this.sessionToContinue(item, repositoryPath, items);
      const spent = session.continued.reportedCostUsd ?? budget.limitUsd;
      return {
        taskId: item.id,
        text: `Your budget limit was raised by $${budget.limitUsd}. Continue where you stopped and finish the task. Do not redo work that is already done.`,
        ...session,
        maxBudgetUsd: Math.ceil((spent + budget.limitUsd) * 100) / 100,
      };
    } catch (error) {
      if (error instanceof SessionUnavailableError) return null;
      throw error;
    }
  }

  /**
   * What a report left In progress with no review means: an implementation stopped before it
   * finished. Its report goes back to Ready, the status implementing starts from, and the new
   * session is told what is already on disk.
   */
  private async continueImplementation(item: QueueItemRecord, taskFilePath: string): Promise<void> {
    await fs.writeFile(
      taskFilePath,
      updateStatusBadge(await fs.readFile(taskFilePath, 'utf8'), 'Ready'),
      'utf8',
    );
    const files = [...this.changedFilesOfTask(item).keys()];
    const continuing = [
      'An earlier session stopped before it finished this task.',
      files.length
        ? `The uncommitted changes in the working tree are that session's work on this same task, not another task in flight: ${files.join(', ')}.`
        : 'It recorded no changed files, so check the working tree for anything it left.',
      'Read those changes and the report, keep what is done, and continue from there. Do not start over or redo finished work.',
    ].join(' ');
    const operator = this.pendingNote?.taskId === item.id ? this.pendingNote.text : undefined;
    this.pendingNote = {
      taskId: item.id,
      text: operator ? `${continuing}\n\n${operator}` : continuing,
    };
  }

  /**
   * What a reply needs before it may be sent: a halt a reply can answer, and a finished execution
   * of the halted task with a stored session on a CLI that can continue one. Anything else is
   * refused: a reply is never sent to a new session.
   */
  private async prepareReply(
    input: DrainResolveInput,
    item: QueueItemRecord | null,
    repositoryPath: string,
    items: QueueItemRecord[],
  ): Promise<PendingReply> {
    const text = input.reply?.trim();
    if (!text) throw new DrainResolveError('A reply needs its text', 400);
    const reason = this.haltEvent?.reason === undefined ? undefined : String(this.haltEvent.reason);
    if (!isReplyableHalt(reason)) {
      throw new DrainResolveError(
        `A ${reason ?? 'halt with no reason'} halt cannot be answered with a reply`,
        409,
      );
    }
    if (!item) {
      throw new DrainResolveError(
        'This halt is not tied to a task; there is no session to reply to',
        409,
      );
    }
    return {
      taskId: item.id,
      text,
      ...(await this.sessionToContinue(item, repositoryPath, items)),
    };
  }

  /**
   * What a clarification does once its answers are in the report. The refine session that asked
   * is continued with them when the report then calls for refine and that session passes every
   * check a reply's session must pass. Otherwise `why` says which check failed, and the task
   * goes on from the report in a new session.
   */
  private async prepareClarification(
    answers: string[],
    item: QueueItemRecord,
    taskFilePath: string,
    repositoryPath: string,
    items: QueueItemRecord[],
  ): Promise<{ pending: PendingReply } | { pending: null; why: string; runsFirst?: boolean }> {
    const content = await fs.readFile(taskFilePath, 'utf8');
    const next = evaluateTaskContent(
      applyClarification(content, answers, new Date().toISOString().slice(0, 10)),
    );
    if (next.action !== 'dispatch' || next.phase !== 'refine') {
      return {
        pending: null,
        why:
          next.action === 'dispatch'
            ? `with the answers written, the report calls for ${next.phase}, not refine`
            : 'with the answers written, the report does not call for refine',
      };
    }
    try {
      return {
        pending: {
          taskId: item.id,
          text: buildClarificationMessage(extractClarificationQuestions(content), answers),
          ...(await this.sessionToContinue(item, repositoryPath, items, 'refine')),
        },
      };
    } catch (error) {
      if (error instanceof SessionUnavailableError) {
        return { pending: null, why: error.why, runsFirst: error.runsFirst };
      }
      throw error;
    }
  }

  /**
   * The session of the task's newest execution, when a turn may continue it: a finished execution
   * that this halt followed, with a stored session on a CLI that can continue one. `onlyPhase`
   * narrows it to an execution of that phase. Anything else throws, and says why.
   */
  private async sessionToContinue(
    item: QueueItemRecord,
    repositoryPath: string,
    items: QueueItemRecord[],
    onlyPhase?: HarnessPhase,
  ): Promise<ContinuedSession> {
    const reason = this.haltEvent?.reason === undefined ? undefined : String(this.haltEvent.reason);
    // An accepted reply is the next thing the run does. The run takes the queue from the top, so
    // a task ahead of this one that is neither finished nor skipped would run first (the queue
    // can be reordered while a run is halted), and the reply would wait on it or be lost.
    for (const earlier of items) {
      if (earlier.queueId === item.queueId) break;
      if (this.status.skippedTaskIds.includes(earlier.id)) continue;
      const file = await resolveTaskFile(repositoryPath, earlier.href);
      if ((await new DrainStateMachine().evaluateFile(file)).action !== 'complete') {
        throw new SessionUnavailableError(
          `Task ${earlier.id} is ahead of ${item.id} in the queue and is not finished, so the run would not send this reply next; finish, skip or reorder it first`,
          `task ${earlier.id} is ahead of ${item.id} in the queue and is not finished`,
          true,
        );
      }
    }
    const continued = new ExecutionStore(this.options.db.getDatabase()).latestForQueueItem(
      item.queueId,
    );
    if (!continued) {
      throw new SessionUnavailableError(
        `Task ${item.id} has no execution to reply to`,
        `task ${item.id} has no execution`,
      );
    }
    if (onlyPhase && continued.phase !== onlyPhase) {
      throw new SessionUnavailableError(
        `Execution ${continued.id} is a ${continued.phase} execution, not ${onlyPhase}`,
        `the task's newest execution is a ${continued.phase} execution, not ${onlyPhase}`,
      );
    }
    if (continued.state === 'running') {
      throw new SessionUnavailableError(
        `Execution ${continued.id} is still running`,
        `execution ${continued.id} is still running`,
      );
    }
    if (continued.haltReason === 'SESSION_LOST') {
      throw new SessionUnavailableError(
        `Execution ${continued.id} was answered by another session, so the agent's session cannot be continued from it; retry starts the phase again`,
        `execution ${continued.id} was answered by another session, so the agent's session cannot be continued from it`,
      );
    }
    // The reply goes to the agent that halted. That is the newest execution only when this very
    // halt followed it (the halt names the execution: the same reason on an older halt of that
    // record is not enough), or when the halt was read from the report before any dispatch: its
    // agent is then the last one that worked on the task. A halt raised in finalize, or by a
    // phase that failed before its process started, has no agent to answer.
    const followsExecution = this.haltEvent?.executionId === continued.id;
    const readFromReport =
      this.haltEvent?.readFromReport === true && this.haltEvent.taskId === item.id;
    if (!followsExecution && !readFromReport) {
      throw new SessionUnavailableError(
        `This ${reason} halt did not follow an agent's execution (the newest is ${continued.phase} ${continued.id}), so there is no session that halted with it`,
        `this halt did not follow the task's newest execution (${continued.phase} ${continued.id})`,
      );
    }
    const sessionId = continued.sessionId;
    if (!sessionId) {
      throw new SessionUnavailableError(
        `Execution ${continued.id} stored no session ID, so there is no session to reply to; retry starts the phase again`,
        `execution ${continued.id} stored no session ID`,
      );
    }
    const phase = (['refine', 'implement', 'review', 'rework'] as const).find(
      (candidate) => candidate === continued.phase,
    );
    if (!phase) {
      throw new SessionUnavailableError(
        `A ${continued.phase} execution cannot be replied to`,
        `a ${continued.phase} execution has no session to continue`,
      );
    }
    // What the session ran with, not what the pipeline says now. The stage gives its parameters
    // (the time limit) when it is still a stage of the same harness.
    const stage = item.pipelineSnapshot?.[phase];
    const sameHarness = stage?.harness.toLowerCase() === continued.harness.toLowerCase();
    const stageConfig: PipelineStageConfig = {
      harness: continued.harness,
      model: continued.model,
      ...(continued.effort ? { effort: continued.effort } : {}),
      ...(continued.sandbox ? { sandbox: continued.sandbox } : {}),
      ...(sameHarness && stage?.parameters ? { parameters: stage.parameters } : {}),
    };
    if (
      ['claude', 'claude-code'].includes(continued.harness.toLowerCase()) &&
      this.options.claudeConnections !== null &&
      (!this.options.adapterFactory || this.options.claudeConnections)
    ) {
      if (!continued.connection)
        throw new SessionUnavailableError(
          'This Claude session has no saved connection identity; retry starts a fresh phase',
          'missing Claude connection identity',
        );
      stageConfig.parameters = { ...stageConfig.parameters, connection: continued.connection.id };
      stageConfig.claudeConnection = continued.connection;
      try {
        await (this.options.claudeConnections ?? new ClaudeConnectionRegistry()).prepare(
          continued.connection.id,
          continued.command,
          10_000,
          continued.connection,
          supervisedClaudeAuth(this.processSupervisor, repositoryPath),
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Claude connection is unavailable';
        throw new SessionUnavailableError(message, message);
      }
    }
    // Decided from the harness first, before an adapter is built for it.
    if (!replyCommand(stageConfig)) {
      throw new SessionUnavailableError(
        unsupportedReplyReason(continued.harness) ??
          `Reply is not available for ${continued.harness} stages: their sessions cannot be continued`,
        unsupportedReplyReason(continued.harness) ??
          `${continued.harness} sessions cannot be continued`,
      );
    }
    let adapter: HarnessAdapter;
    try {
      adapter =
        this.options.adapterFactory?.(phase, stageConfig, this.processSupervisor) ??
        resolveHarnessAdapter(
          stageConfig,
          repositoryPath,
          this.processSupervisor,
          this.options.claudeConnections,
        );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new SessionUnavailableError(message, message);
    }
    if (!adapter.resumesSessions) {
      throw new SessionUnavailableError(
        `Reply is not available for ${continued.harness} stages: ${adapter.name} cannot continue a session`,
        `${adapter.name} cannot continue a session`,
      );
    }
    const issues = (await this.compatibilityChecker()?.checkReply(phase, stageConfig)) ?? [];
    if (issues.length > 0) {
      const found = issues.map((issue) => issue.message).join('; ');
      throw new SessionUnavailableError(
        `Reply preflight failed: ${found}`,
        `the CLI check failed: ${found}`,
      );
    }
    return { continued: { ...continued, sessionId }, phase, stageConfig };
  }

  /** Retry and clarify keep the halted task's bundle; anything else must leave a clean tree. */
  private async assertResumable(
    repositoryPath: string,
    taskFilePath: string | null,
    item: QueueItemRecord | null,
  ): Promise<void> {
    try {
      await this.assertProjectStillRegistered(repositoryPath);
      await assertSafeGit(repositoryPath, taskFilePath === null);
      if (taskFilePath) {
        await this.validateDirtyBundle(taskFilePath, repositoryPath, item ?? undefined);
      }
      await this.assertRemoteState(repositoryPath, true);
    } catch (error) {
      // A preflight cut short by a stop (a killed fetch) answers as the stop, not a conflict.
      if (this.stopped) throw new DrainResolveError('The daemon is stopping', 503);
      throw new DrainResolveError(
        `Resume preflight failed: ${error instanceof Error ? error.message : String(error)}`,
        409,
      );
    }
  }

  /** Kills the running harness group and ends the run; the bundle stays on disk. */
  private async abort(input: DrainResolveInput): Promise<DrainResolveOutcome> {
    const supervisor = this.haltSupervisor;
    const hasRun = this.isActive() || this.status.state === 'halted';
    if (!hasRun && !supervisor.isHalted) {
      throw new DrainResolveError('No queue run or halt to abort', 409);
    }
    const previousHalt = this.haltEvent ?? supervisor.currentHalt ?? null;
    if (hasRun) {
      this.resolutions.push({
        action: 'abort',
        taskId: this.status.taskId ?? undefined,
        note: input.note,
        haltReason: previousHalt ? String(previousHalt.reason) : undefined,
        haltTimestamp: previousHalt?.timestamp,
        timestamp: new Date().toISOString(),
      });
      this.persist();
      this.beginInterruption('abort');
      try {
        await this.processSupervisor.cancelAll({ signal: 'SIGTERM', gracePeriodMs: 2_000 });
        await this.pending;
      } finally {
        this.endInterruption();
      }
      this.status.state = 'aborted';
      this.status.phase = null;
      this.status.message = 'Queue run aborted by the operator';
      this.haltEvent = null;
      this.persist();
    }
    const resolution = supervisor.resolve({
      action: 'abort',
      taskId: this.status.taskId ?? undefined,
      note: input.note,
      ...(hasRun ? this.runFields() : {}),
    });
    return {
      action: 'abort',
      message: resolution.message ?? '',
      previousHalt,
      status: this.getStatus(),
    };
  }

  /**
   * True when the loop must stop before its next step: an abort or stop is in progress, or a
   * halt was raised elsewhere, which the run adopts as its own.
   */
  private shouldStop(): boolean {
    if (this.interruption) return true;
    const supervisor = this.haltSupervisor;
    if (supervisor.isHalted && this.isActive()) {
      this.status.state = 'halted';
      this.haltEvent = supervisor.currentHalt ?? null;
      this.status.message = this.haltEvent?.message ?? 'Halted by the halt supervisor';
      this.persist();
      return true;
    }
    return !this.isActive();
  }

  async waitForCompletion(): Promise<DrainRunStatus> {
    await this.pending;
    return this.getStatus();
  }

  async start(projectId: string): Promise<DrainRunStatus> {
    if (this.stopped) throw new DrainStartError('The daemon is stopping', 503);
    if (this.isRunning) {
      const runningId = this.runningProjectId;
      const running = runningId
        ? new ProjectStore(this.options.db.getDatabase()).getProject(runningId)
        : null;
      throw new DrainStartError(
        running
          ? `A queue run is already active for project "${running.name}" (${running.id})`
          : 'A queue run is already active',
        409,
      );
    }
    if (this.haltSupervisor.isHalted || this.status.state === 'halted') {
      throw new DrainStartError('Resolve the current halt before starting a queue', 409);
    }
    this.starting = true;
    this.startingProjectId = projectId;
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
        await assertSafeGit(repositoryPath, false);
        await this.assertRemoteState(repositoryPath, true);
        let unfinished = this.unpublishedCommits(repositoryPath).length;
        const pending: QueueItemRecord[] = [];
        for (const item of items) {
          const taskFile = await resolveTaskFile(repositoryPath, item.href);
          if ((await new DrainStateMachine().evaluateFile(taskFile)).action !== 'complete') {
            unfinished++;
            pending.push(item);
          }
        }
        await this.assertTreeFitsStart(repositoryPath, pending[0]);
        if (unfinished === 0) throw new Error('Queue has no unfinished tasks');
        // Only pipelines that will run a phase: a finished item's harness is never invoked.
        await this.assertHarnessesCompatible(pending);
        const unaligned = await this.unalignedSkills(pending);
        if (unaligned.length > 0) {
          throw new DrainStartError(
            `Skill preflight failed: ${unalignedMessage(unaligned)}`,
            409,
            unaligned,
          );
        }
        const readOnly = this.readOnlyStages(pending);
        if (readOnly.length > 0) {
          throw new DrainStartError(
            `Permission preflight failed: ${readOnlyMessage(readOnly)}`,
            409,
            undefined,
            readOnly,
          );
        }
        if (this.stopped) throw new DrainStartError('The daemon is stopping', 503);
        this.preflighted = new Set(pending.map((item) => item.queueId));
      } catch (error) {
        if (error instanceof DrainStartError) throw error;
        if (this.stopped) throw new DrainStartError('The daemon is stopping', 503);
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
        skippedTaskIds: [],
      };
      this.haltEvent = null;
      this.resolutions = [];
      this.pendingReply = null;
      this.persist();
      const snapshot = this.getStatus();
      this.pending = this.run(repositoryPath).catch((error: unknown) => {
        this.halt(error instanceof Error ? error.message : String(error), 'UNEXPECTED_STATUS');
      });
      return snapshot;
    } finally {
      this.starting = false;
      this.startingProjectId = null;
    }
  }

  /**
   * The first task of the run's queue, as it is now, that still has work: not skipped, not
   * complete on disk. Read again for each task, so a task added or moved during the run is taken
   * in queue order, and one removed is not.
   */
  private async nextWaitingItem(
    queue: QueueStore,
    projectId: string,
    repositoryPath: string,
  ): Promise<QueueItemRecord | null> {
    for (const item of queue.list(projectId)) {
      if (this.status.skippedTaskIds.includes(item.id)) continue;
      const taskFilePath = await resolveTaskFile(repositoryPath, item.href);
      if ((await new DrainStateMachine().evaluateFile(taskFilePath)).action === 'complete')
        continue;
      return item;
    }
    return null;
  }

  /** The per-task start checks, for a task the run did not check when it started. */
  private async preflightAddedTask(item: QueueItemRecord): Promise<string | null> {
    const prefix = `Preflight failed for task ${item.id}, added after the run's checks`;
    try {
      await this.assertHarnessesCompatible([item]);
      const unaligned = await this.unalignedSkills([item]);
      if (unaligned.length > 0) return `${prefix}: ${unalignedMessage(unaligned)}`;
      const readOnly = this.readOnlyStages([item]);
      if (readOnly.length > 0) return `${prefix}: ${readOnlyMessage(readOnly)}`;
      return null;
    } catch (error) {
      return `${prefix}: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  private async run(repositoryPath: string): Promise<void> {
    const db = this.options.db.getDatabase();
    const pipelines = new PipelineStore(db);
    const queue = new QueueStore(db);
    try {
      await this.publishPendingCommits(repositoryPath);
    } catch (error) {
      this.halt(
        error instanceof Error ? error.message : String(error),
        gitSafetyReason(error, 'GIT_PUSH_FAILED'),
      );
      return;
    }
    // Taken once per run: HEAD may only move through the active task's own commits, which are a
    // refine's docs-only commits and finalize's.
    let expectedHead = await readHead(repositoryPath);
    const projectId = this.status.projectId!;
    while (true) {
      const next = await this.nextWaitingItem(queue, projectId, repositoryPath);
      if (!next) break;
      // Read again with no await in between: removed since (e.g. its pipeline was archived), it
      // is not run; changed since, the run takes it as it is now. From here the queue routes keep
      // the item in place.
      const item = queue.list(projectId).find((candidate) => candidate.queueId === next.queueId);
      if (!item) continue;
      this.activeQueueId = item.queueId;
      const taskFilePath = await resolveTaskFile(repositoryPath, item.href);
      if (!item.pipelineSnapshot && !this.preflighted.has(item.queueId)) {
        const failure = await this.preflightAddedTask(item);
        if (this.shouldStop()) return;
        if (failure) {
          // The halt holds this task: a retry or a skip acts on it, not on the one before it.
          this.status.taskId = item.id;
          this.status.phase = null;
          this.halt(failure, 'HARNESS_EXECUTION_FAILED', item.id);
          return;
        }
        this.preflighted.add(item.queueId);
      }
      // The task runs its whole cycle on the pipeline as it was when the task first started;
      // edits made since then reach only tasks that have not started.
      let pipeline = item.pipelineSnapshot;
      if (!pipeline) {
        const current = pipelines.getPipeline(item.assignedPipeline);
        if (!current) {
          this.halt(`Unknown pipeline ID: ${item.assignedPipeline}`, 'UNEXPECTED_STATUS', item.id);
          return;
        }
        const initial = await new DrainStateMachine({ pipeline: current }).evaluateFile(
          taskFilePath,
        );
        if (
          initial.action === 'dispatch' &&
          initial.phase !== 'finalize' &&
          this.options.homeLabProbe !== null &&
          (!this.options.adapterFactory || this.options.homeLabProbe)
        ) {
          try {
            await assertHomeLabPipelineAvailable(current, {
              ...this.options.homeLabProbe,
              signal: this.interruptController.signal,
            });
          } catch (error) {
            if (this.shouldStop()) return;
            this.halt(
              error instanceof Error ? error.message : String(error),
              'HARNESS_EXECUTION_FAILED',
              item.id,
            );
            return;
          }
          if (this.shouldStop()) return;
        }
        if (
          initial.action === 'dispatch' &&
          initial.phase !== 'finalize' &&
          this.options.claudeConnections !== null &&
          (!this.options.adapterFactory || this.options.claudeConnections)
        ) {
          try {
            const registry = this.options.claudeConnections ?? new ClaudeConnectionRegistry();
            const bindings = new Map<string, ClaudeConnectionBinding>();
            for (const phase of ['refine', 'implement', 'review', 'rework'] as const) {
              const stage = current[phase];
              if (!['claude', 'claude-code'].includes(stage.harness.toLowerCase())) continue;
              const connection = String(stage.parameters?.connection ?? 'subscription');
              if (!bindings.has(connection))
                bindings.set(
                  connection,
                  (
                    await registry.prepare(
                      connection,
                      'claude',
                      10_000,
                      undefined,
                      supervisedClaudeAuth(this.processSupervisor, repositoryPath),
                    )
                  ).binding,
                );
              if (this.shouldStop()) return;
              current[phase] = { ...stage, claudeConnection: bindings.get(connection)! };
            }
          } catch (error) {
            if (this.shouldStop()) return;
            this.halt(
              error instanceof Error ? error.message : 'Claude authentication failed',
              'HARNESS_EXECUTION_FAILED',
              item.id,
            );
            return;
          }
        }
        pipeline = queue.snapshotPipeline(item.queueId, current);
      }
      const machine = new DrainStateMachine({
        repoRoot: repositoryPath,
        pipeline,
        recordedFailedRounds: () => this.recordedFailedReviews(item.queueId),
        extraReviewRounds: () => this.grantedReviewRounds(item.queueId),
      });
      this.status.taskId = item.id;
      // A new task has no phase yet; the previous task's must not carry over to it.
      this.status.phase = null;
      this.persist();
      while (true) {
        await this.waitWhilePaused();
        if (this.shouldStop()) return;
        try {
          await this.assertProjectStillRegistered(repositoryPath);
          await this.assertTaskFileStillContained(repositoryPath, item.href, taskFilePath);
          await assertSafeGit(repositoryPath, false);
          await this.validateDirtyBundle(taskFilePath, repositoryPath, item);
          await this.assertHeadUnchanged(repositoryPath, expectedHead);
        } catch (error) {
          this.halt(
            error instanceof Error ? error.message : String(error),
            gitSafetyReason(error, 'FOREIGN_GIT_CONFLICT'),
            item.id,
          );
          return;
        }
        let decision = await machine.evaluateFile(taskFilePath);
        // A reply continues the halted phase's own session: the phase is the one that halted,
        // not the one the badge would start, and the halt the badge still shows is not raised again.
        const reply = this.pendingReply?.taskId === item.id ? this.pendingReply : null;
        if (decision.action === 'halt' && decision.reason === 'INTERRUPTED_IMPLEMENTATION') {
          if (!reply) {
            await this.continueImplementation(item, taskFilePath);
            decision = await machine.evaluateFile(taskFilePath);
          }
        }
        // A retry's note is for this task alone, and for the first harness phase it starts.
        const note = this.pendingNote?.taskId === item.id ? this.pendingNote.text : undefined;
        if (decision.action === 'halt' && !reply) {
          this.halt(decision.message ?? `Halted: ${decision.reason}`, decision.reason, item.id, {
            clarificationQuestions: decision.clarificationQuestions,
            failedRounds: decision.failedRounds,
            maxReworkRounds: decision.maxReworkRounds,
            latestReview: await this.latestReview(taskFilePath, decision.reason),
            // No agent ran for this halt: it is what the report shows now.
            readFromReport: true,
          });
          return;
        }
        if (decision.action === 'complete') {
          await assertSafeGit(repositoryPath, true);
          this.status.completedTasks += 1;
          this.activeQueueId = null;
          break;
        }

        const phase: DrainPhase =
          reply?.phase ?? (decision as Extract<typeof decision, { action: 'dispatch' }>).phase;
        const stageConfig = reply
          ? reply.stageConfig
          : (decision as Extract<typeof decision, { action: 'dispatch' }>).stageConfig;
        if (phase === 'finalize') {
          // A QA badge alone never authorizes a commit; the report's newest review must pass.
          const gate = evaluateReportReviewGate(await fs.readFile(taskFilePath, 'utf8'), {
            humanApproved: this.resolutions.some(
              (resolution) => resolution.action === 'approve' && resolution.taskId === item.id,
            ),
          });
          if (!gate.authorized) {
            this.halt(gate.message, gate.haltReason ?? 'REVIEW_GATE_FAILED', item.id, {
              latestReview: gate.latestReview,
            });
            return;
          }
          // And the bytes to be committed must be the bytes that passed.
          let changed: Awaited<ReturnType<DrainCoordinator['changedSinceReview']>>;
          try {
            changed = await this.changedSinceReview(item, taskFilePath, repositoryPath);
          } catch (error) {
            // Unverified is not unchanged: nothing is committed until the tree can be compared.
            this.halt(
              'The tree could not be compared with the one that passed review: ' +
                `${error instanceof Error ? error.message : String(error)}. Nothing was committed;` +
                ' retry once Git can read the tree.',
              'REVIEWED_CHANGE_DIFFERS',
              item.id,
            );
            return;
          }
          if (changed) {
            // Back In Review, so a retry reviews the tree again.
            let badgeWritten = true;
            try {
              const content = await fs.readFile(taskFilePath, 'utf8');
              await fs.writeFile(taskFilePath, updateStatusBadge(content, 'In Review'), 'utf8');
            } catch (error) {
              badgeWritten = false;
              const message = error instanceof Error ? error.message : String(error);
              console.error(`[baymax] report could not be set back to In Review: ${message}`);
            }
            this.halt(
              this.changedSinceReviewMessage(changed, badgeWritten),
              'REVIEWED_CHANGE_DIFFERS',
              item.id,
            );
            return;
          }
        }
        // The checks above ran before the pause; after a real wait, run the iteration again so
        // HEAD, the tree, the decision and the review gate are re-checked before any dispatch.
        if (await this.waitWhilePaused()) continue;
        if (this.shouldStop()) return;
        this.status.phase = phase;
        this.persist();
        this.broadcast({
          type: 'task:stage_start',
          timestamp: new Date().toISOString(),
          taskId: item.id,
          data: {
            taskFile: taskFilePath,
            phase,
            harness: stageConfig?.harness ?? 'finalize',
            model: stageConfig?.model,
            ...(reply ? { reply: true, continuesExecutionId: reply.continued.id } : {}),
          },
        });
        // Taken here, once: whatever the turn leads to, the next iteration is an ordinary one.
        if (reply) this.pendingReply = null;
        // The note the same: this phase gets it, or it is finalize, which has no agent to tell.
        if (note !== undefined) this.pendingNote = null;
        // Set once a harness phase starts, so a halt it leads to is written onto its record.
        let executionId: string | undefined;
        // What that execution's agent reported; every halt written onto its record carries it.
        let report: OutcomeReport | null | undefined;
        try {
          if (phase === 'finalize') {
            // The default finalize returns the HEAD it published; the injected hook is trusted.
            expectedHead =
              (await this.finalize(taskFilePath, repositoryPath, item.href, item)) ??
              (await readHead(repositoryPath));
            if (this.shouldStop()) return;
          } else {
            executionId = crypto.randomUUID();
            const result = await this.executePhase(
              phase,
              taskFilePath,
              repositoryPath,
              stageConfig,
              machine,
              executionId,
              item,
              reply,
              note,
            );
            report = result.outcomeReport;
            // Every harness execution costs something, so it is recorded whatever its outcome.
            this.recordPhaseCost(
              executionId,
              item,
              taskFilePath,
              repositoryPath,
              phase,
              stageConfig,
              result,
            );
            if (this.shouldStop()) return;
            if (phase === 'refine') {
              expectedHead = await this.acceptRefineCommits(
                repositoryPath,
                taskFilePath,
                expectedHead,
              );
            }
            // A halt the agent's report raised stands where the runner found nothing wrong, so
            // the checks made after such a phase come first: a commit keeps its own reason.
            // After a reply turn they come before any halt of the turn, whatever its reason.
            if (reply || isReportHalt(result.haltReason)) {
              await this.assertPhaseLeftRepositorySafe(
                repositoryPath,
                item.href,
                taskFilePath,
                expectedHead,
              );
            }
            if (!result.success || result.shouldHalt) {
              // A runner's cap halt carries no counts; the task's machine supplies them.
              const capped =
                result.haltReason === 'REWORK_CAP_EXCEEDED'
                  ? await machine.evaluateFile(taskFilePath)
                  : null;
              const reason = result.haltReason ?? 'HARNESS_EXECUTION_FAILED';
              this.recordExecutionHalt(executionId, reason);
              this.halt(result.error ?? `Phase ${phase} failed`, reason, item.id, {
                ...(capped?.action === 'halt'
                  ? {
                      failedRounds: capped.failedRounds,
                      maxReworkRounds: capped.maxReworkRounds,
                    }
                  : {}),
                latestReview: await this.latestReview(taskFilePath, result.haltReason),
                // The questions a clarification halt asks, as the runner read them from the report.
                ...('clarificationQuestions' in result && result.clarificationQuestions
                  ? { clarificationQuestions: result.clarificationQuestions }
                  : {}),
                ...agentHaltFields(report),
                executionId,
              });
              return;
            }
          }
          await this.assertPhaseLeftRepositorySafe(
            repositoryPath,
            item.href,
            taskFilePath,
            expectedHead,
          );
          const after = await machine.evaluateFile(taskFilePath);
          const valid =
            (phase === 'refine' && after.taskStatus === 'Ready') ||
            (phase === 'implement' && after.taskStatus === 'In Review') ||
            (phase === 'review' &&
              (after.taskStatus === 'QA' || after.taskStatus === 'In progress')) ||
            (phase === 'rework' && after.taskStatus === 'In Review') ||
            (phase === 'finalize' && after.taskStatus === 'Done');
          if (!valid) {
            this.recordExecutionHalt(executionId, 'STATUS_UNCHANGED');
            this.halt(
              `Phase ${phase} did not produce its expected disk transition`,
              'STATUS_UNCHANGED',
              item.id,
              { ...agentHaltFields(report), executionId },
            );
            return;
          }
          this.broadcast({
            type: 'task:stage_complete',
            timestamp: new Date().toISOString(),
            taskId: item.id,
            data: { exitCode: 0, newDiskBadge: after.taskStatus },
          });
        } catch (error) {
          const reason =
            error instanceof UnsafeBundleError
              ? 'FOREIGN_GIT_CONFLICT'
              : gitSafetyReason(error, 'HARNESS_EXECUTION_FAILED');
          this.recordExecutionHalt(executionId, reason);
          this.halt(
            error instanceof Error ? error.message : String(error),
            reason,
            item.id,
            // Unset for finalize. For a phase that failed before its process started it names an
            // execution that has no record, so nothing can be continued from it.
            { ...agentHaltFields(report), executionId },
          );
          return;
        }
      }
    }
    if (this.shouldStop()) return;
    this.activeQueueId = null;
    this.status.state = 'completed';
    this.status.taskId = null;
    this.status.phase = null;
    this.status.message = `Completed ${this.status.completedTasks} queued task(s)`;
    this.persist();
  }

  private async assertProjectStillRegistered(repositoryPath: string): Promise<ProjectRecord> {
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
    return project;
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
    stageConfig: PipelineStageConfig | undefined,
    // The task's own machine, so a runner's pre- and post-checks use the task's review limit.
    stateMachine: DrainStateMachine,
    executionId: string,
    item: QueueItemRecord,
    reply: PendingReply | null = null,
    /** The note of the retry that starts this phase; a reply turn never has one. */
    operatorNote?: string,
  ) {
    if (!stageConfig) throw new Error(`No pipeline stage configured for ${phase}`);
    const project = await this.assertProjectStillRegistered(repositoryPath);
    // Read and checked again for every phase, so an edit applies from the next phase on and a
    // reference that moved or vanished stops the phase instead of reaching a command line.
    const referenceRepositories = currentReferenceRepositories(project);
    // The usage the CLI reported, if its adapter reads events; the runners do not carry it.
    const reported: ReportedUsage = {};
    const harnessAdapter =
      this.options.adapterFactory?.(phase, stageConfig, this.processSupervisor) ??
      resolveHarnessAdapter(
        stageConfig,
        repositoryPath,
        this.processSupervisor,
        this.options.claudeConnections,
      );
    const output = this.executionOutput(
      executionId,
      item.id,
      repositoryPath,
      harnessAdapter.readsEvents === true,
    );
    const adapter = this.recordingAdapter(
      harnessAdapter,
      executionId,
      item,
      path.relative(repositoryPath, taskFilePath).replaceAll(path.sep, '/'),
      phase,
      stageConfig,
      reported,
      output,
      taskFilePath,
      reply?.continued.id,
    );
    const options = {
      taskFilePath,
      workingDirectory: repositoryPath,
      stageConfig,
      adapter,
      stateMachine,
      onStdoutChunk: output.stdout,
      onStderrChunk: output.stderr,
      outcomeSchemaDir: this.dataDir,
      referenceRepositories,
    };
    const runPhase = () => {
      if (reply) {
        return runReplyPhase({
          ...options,
          phase,
          message: reply.text,
          sessionId: reply.continued.sessionId,
          maxBudgetUsd: reply.maxBudgetUsd,
        });
      }
      const started = { ...options, operatorNote, skill: stageSkill(phase, stageConfig) };
      switch (phase) {
        case 'refine':
          return runRefinementPhase(started);
        case 'implement':
          return runImplementationPhase(started);
        case 'review':
          return runReviewPhase(started);
        case 'rework':
          return runReworkPhase(started);
      }
    };
    // What was dirty before the phase. The bundle check that ran just before it passed, so every
    // path dirty after the phase that was clean here appeared while the phase ran. Unreadable means
    // nothing is recorded, and an undeclared change then halts as foreign, as it always did.
    const before = await this.dirtyPaths(repositoryPath).catch(() => null);
    this.harnessesRunning += 1;
    try {
      return { ...(await runPhase()), ...reported };
    } finally {
      this.harnessesRunning -= 1;
      // Whatever the runner did, including returning before it reached the adapter.
      output.close();
      if (before) {
        const after = await this.dirtyPaths(repositoryPath).catch(() => null);
        if (after) {
          const files = [...after].filter((file) => !before.has(file)).sort();
          const runId = this.status.runId;
          if (runId) {
            this.writeExecution(executionId, (store) =>
              store.recordChangedFiles({ executionId, runId, queueId: item.queueId, phase, files }),
            );
          }
        }
      }
    }
  }

  /**
   * Wraps a phase's adapter so its execution record is written when the process starts and again
   * when it exits. The record shares its ID with the execution's cost ledger row.
   */
  private recordingAdapter(
    adapter: HarnessAdapter,
    executionId: string,
    item: QueueItemRecord,
    taskFile: string,
    phase: HarnessPhase,
    stageConfig: PipelineStageConfig,
    reported: ReportedUsage,
    output: ExecutionOutput,
    taskFilePath: string,
    /** The execution a reply turn continues; unset for a phase that starts its own session. */
    continuesExecutionId?: string,
  ): HarnessAdapter {
    const { runId, projectId } = this.status;
    return {
      kind: adapter.kind,
      name: adapter.name,
      // The runner asks for an outcome report only when the adapter says how it takes a schema.
      outputSchemaAs: adapter.outputSchemaAs,
      resumesSessions: adapter.resumesSessions,
      reportsSessionUsage: adapter.reportsSessionUsage,
      // A home-lab stage first takes a slot of its server, shared with every run of the daemon.
      execute: (prompt, cwd, options) =>
        this.withHomeLabSlot(stageConfig, async () => {
          const started = Date.now();
          let connection: ClaudeConnectionBinding | undefined;
          const finish = (result?: HarnessExecutionResult) =>
            this.writeExecution(executionId, (store) =>
              store.finish(executionId, {
                // An adapter that reports no process exit code (a test fake) reported the real one.
                exitCode:
                  result?.processExitCode !== undefined
                    ? result.processExitCode
                    : (result?.exitCode ?? null),
                signal: result?.signal ?? null,
                timedOut: result?.timedOut === true,
                durationMs: result?.durationMs ?? Date.now() - started,
                // Only a run that was asked for a report can have given one.
                reportedCostUsd: result?.reportedCostUsd,
                // A review's report also says how it verified the change, which is stored with it.
                report: options?.outputSchema
                  ? parseOutcomeReport(
                      result?.structuredOutput,
                      phase === 'review' ? 'review' : undefined,
                    )
                  : null,
              }),
            );
          // Counted before the review runs, so a heading it adds can be told from an older one.
          const reviewBefore = phase === 'review' ? await this.reviewState(taskFilePath) : null;
          try {
            const result = await adapter.execute(prompt, cwd, {
              ...options,
              onInvocation: (invocation) => {
                connection = invocation.connection;
                this.writeExecution(executionId, (store) =>
                  store.start({
                    id: executionId,
                    runId,
                    projectId,
                    queueId: item.queueId,
                    taskId: item.id,
                    taskFile,
                    phase,
                    harness: stageConfig.harness,
                    model: stageConfig.model,
                    effort: stageConfig.effort,
                    sandbox: stageConfig.sandbox,
                    ...this.skillStarted(store, phase, stageConfig, continuesExecutionId),
                    continuesExecutionId,
                    connection,
                    command: invocation.command,
                    args: invocation.args,
                    cwd: invocation.cwd,
                    env: invocation.env,
                  }),
                );
              },
              onEvent: (event) => {
                // Written as it arrives, so a run cut off mid-phase still leaves its session ID. A
                // turn that was to continue a session stores only that session: one that another
                // session answered must leave nothing a later reply could continue.
                if (
                  event.kind === 'session' &&
                  (!options?.resumeSessionId || event.sessionId === options.resumeSessionId)
                ) {
                  this.writeExecution(executionId, (store) =>
                    store.setSessionId(executionId, event.sessionId),
                  );
                }
                output.event(event);
                options?.onEvent?.(event);
              },
            });
            // A CLI that reports a continued session's total is recorded with this turn's part.
            reported.usage =
              result?.usage && continuesExecutionId && adapter.reportsSessionUsage
                ? this.turnUsage(result.usage, continuesExecutionId)
                : result?.usage;
            reported.renderedFromEvents = result?.renderedFromEvents;
            reported.billingMode = connection?.billingMode;
            if (connection?.billingMode === 'api' && result?.reportedCostUsd !== undefined) {
              const previous = continuesExecutionId
                ? new ExecutionStore(this.options.db.getDatabase()).get(continuesExecutionId)
                    ?.reportedCostUsd
                : 0;
              if (previous !== undefined && previous !== null && result.reportedCostUsd >= previous)
                reported.reportedApiCostUsd = result.reportedCostUsd - previous;
            }
            finish(result);
            await this.recordReviewVerdict(executionId, taskFilePath, reviewBefore);
            return result;
          } catch (error) {
            finish();
            await this.recordReviewVerdict(executionId, taskFilePath, reviewBefore);
            throw error;
          } finally {
            output.close();
          }
        }),
    };
  }

  /**
   * The home-lab server a stage runs on, as the key its slots are counted by, with the number it
   * runs at once; null for a stage that is not a home-lab one. The rule that picks the server is
   * the one `resolveHarnessAdapter` uses to pick the home-lab adapter.
   */
  private homeLabSlotFor(
    stageConfig: PipelineStageConfig,
  ): { key: string; label: string; limit: number } | null {
    const harness = stageConfig.harness.toLowerCase();
    if (harness !== 'homelab' && harness !== 'opencode') return null;
    const params = parseStageParameters(stageConfig.parameters);
    const endpoint = effectiveHomeLabEndpoint(params);
    if (harness === 'opencode' && !params.server && !endpoint) return null;
    const servers = new HomeLabServerStore(this.options.db.getDatabase()).list();
    const server = params.server
      ? servers.find((candidate) => candidate.id === params.server)
      : servers.find((candidate) => homeLabEndpointsMatch(candidate.url, endpoint));
    let key = params.server ?? server?.id;
    if (!key) {
      try {
        key = endpoint ? normalizeEndpointUrl(endpoint) : 'homelab';
      } catch {
        key = endpoint ?? 'homelab';
      }
    }
    return { key, label: server?.name ?? key, limit: server?.maxConcurrentPhases ?? 1 };
  }

  /**
   * Runs a phase's process once its home-lab server has a free slot, and gives the slot back when
   * it ends. While it waits the run status says so; an abort or a daemon stop ends the wait, and
   * the phase never starts. Other stages run at once.
   */
  private async withHomeLabSlot<T>(
    stageConfig: PipelineStageConfig,
    run: () => Promise<T>,
  ): Promise<T> {
    const slot = this.homeLabSlotFor(stageConfig);
    if (!slot) return run();
    let release: () => void;
    try {
      release = await this.homeLabSlots.acquire(slot.key, slot.limit, {
        signal: this.interruptController.signal,
        onWait: (busy, limit) => {
          this.waitingFor = `Waiting for a free slot on home-lab server "${slot.label}" (${busy} of ${limit} in use)`;
        },
      });
    } finally {
      this.waitingFor = null;
    }
    try {
      return await run();
    } finally {
      release();
    }
  }

  /**
   * The directory the database file is in, where the outcome schema file is kept; null for an
   * in-memory database, which has none.
   */
  private get dataDir(): string | null {
    const transcripts = this.transcriptsDir;
    return transcripts ? path.dirname(transcripts) : null;
  }

  /** The directory execution transcripts are written to, or null when none are kept. */
  get transcriptsDir(): string | null {
    return this.options.transcriptsDir ?? getTranscriptsDir(this.options.db.dbPath);
  }

  /**
   * Returns how an execution's output is saved and sent. The transcript is opened by the first
   * line saved, and a line is written before its frame goes out, so anything a socket delivered
   * can already be read back.
   * The transcript is an audit trail: when it cannot be written, the reason is logged once and
   * the frames are still sent, without a sequence number.
   */
  private executionOutput(
    executionId: string,
    taskId: string,
    repositoryPath: string,
    readsEvents: boolean,
  ): ExecutionOutput {
    // The transcript is opened by its first line, so a phase that prints nothing (a runner that
    // stops in its own pre-check) leaves no file and holds nothing open.
    let writer: TranscriptWriter | null = null;
    let unavailable = false;
    const disable = (reason: string) => {
      console.error(`[baymax] transcript not saved for execution ${executionId}: ${reason}`);
      unavailable = true;
      try {
        writer?.close();
      } catch {
        // Already unusable.
      }
      writer = null;
    };
    const save = (stream: TranscriptStream, payload: TranscriptPayload, ts: string) => {
      if (unavailable) return undefined;
      try {
        if (!writer) {
          const directory = this.transcriptsDir;
          if (!directory) {
            unavailable = true;
            return undefined;
          }
          if (isInsideRepository(directory, repositoryPath)) {
            // A file there would be a foreign change and trip the bundle check.
            disable(`${directory} is inside the repository ${repositoryPath}`);
            return undefined;
          }
          writer = new TranscriptWriter(directory, executionId);
        }
        return writer.append(stream, payload, ts).seq;
      } catch (error) {
        disable(error instanceof Error ? error.message : String(error));
        return undefined;
      }
    };
    const chunkFrame = (type: 'task:stdout' | 'task:stderr', chunk: string, saved: boolean) => {
      const timestamp = new Date().toISOString();
      const stream = type === 'task:stdout' ? 'stdout' : 'stderr';
      const seq = saved ? save(stream, { chunk }, timestamp) : undefined;
      this.broadcast({
        type,
        timestamp,
        taskId,
        executionId,
        ...(seq === undefined ? {} : { seq }),
        chunk,
        data: { chunk },
      });
    };
    return {
      // An event-mode adapter's stdout is text rendered from its events: sent, never saved twice.
      stdout: (chunk) => chunkFrame('task:stdout', chunk, !readsEvents),
      stderr: (chunk) => chunkFrame('task:stderr', chunk, true),
      event: (event) => {
        const timestamp = new Date().toISOString();
        const seq = save('event', { event }, timestamp);
        this.broadcast({
          type: 'task:event',
          timestamp,
          taskId,
          executionId,
          ...(seq === undefined ? {} : { seq }),
          data: { event },
        });
      },
      close: () => {
        // Nothing is saved after the phase has ended; closing twice is harmless.
        unavailable = true;
        try {
          writer?.close();
        } catch {
          // Nothing more can be written either way.
        }
        writer = null;
      },
    };
  }

  /**
   * The skill an execution is recorded with: the stage's skill and that skill's current version
   * in the registry. A reply turn names no skill, so it repeats what the execution it continues
   * was started with.
   */
  private skillStarted(
    store: ExecutionStore,
    phase: HarnessPhase,
    stageConfig: PipelineStageConfig,
    continuesExecutionId?: string,
  ): { skillKey: string; skillVersion: number | null } {
    const continued = continuesExecutionId ? store.get(continuesExecutionId) : null;
    if (continued?.skillKey) {
      return { skillKey: continued.skillKey, skillVersion: continued.skillVersion };
    }
    const skillKey = stageSkill(phase, stageConfig);
    const stored = new SkillStore(this.options.db.getDatabase()).getSkill(skillKey);
    return { skillKey, skillVersion: stored?.version ?? null };
  }

  /**
   * Applies one write to the execution records. They are an audit trail, so a failed write is
   * logged and never fails or halts the run.
   */
  private writeExecution(context: string, write: (store: ExecutionStore) => void): void {
    try {
      write(new ExecutionStore(this.options.db.getDatabase()));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[baymax] execution record write failed (${context}): ${message}`);
    }
  }

  /** A report's badge and verdict heading count now; null when it cannot be read. */
  private async reviewState(
    taskFilePath: string,
  ): Promise<{ badge: string; headings: number } | null> {
    try {
      const content = await fs.readFile(taskFilePath, 'utf8');
      return {
        badge: readStatusBadge(content),
        headings: extractReviewVerdictHeadings(content).length,
      };
    } catch {
      return null;
    }
  }

  /**
   * This turn's part of a usage that counts the whole session: the total less what the session's
   * earlier executions were recorded with, never below zero.
   */
  private turnUsage(total: HarnessUsage, continuesExecutionId: string): HarnessUsage {
    let earlier: ExecutionRecord[] = [];
    try {
      earlier = new ExecutionStore(this.options.db.getDatabase()).sessionChain(
        continuesExecutionId,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(
        `[baymax] session usage could not be read (${continuesExecutionId}): ${message}`,
      );
    }
    const spent = { input: 0, output: 0, cache: 0 };
    for (const record of earlier) {
      spent.input += record.tokens?.inputTokens ?? 0;
      spent.output += record.tokens?.outputTokens ?? 0;
      spent.cache += record.tokens?.cacheTokens ?? 0;
    }
    // The ledger holds cache reads and writes as one number: reads are taken off first.
    const cacheRead = Math.max(0, total.cachedInputTokens - spent.cache);
    const cacheLeft = Math.max(0, spent.cache - total.cachedInputTokens);
    return {
      inputTokens: Math.max(0, total.inputTokens - spent.input),
      outputTokens: Math.max(0, total.outputTokens - spent.output),
      cachedInputTokens: cacheRead,
      cacheWriteTokens: Math.max(0, total.cacheWriteTokens - cacheLeft),
    };
  }

  /**
   * Writes how a review left its report onto its execution record, once its process has ended
   * and before the runner evaluates the report again: the badge decides, whatever the heading
   * says. Only a review that moved the badge has given a verdict: a reply turn that leaves a
   * failed round where it was is not a second round. `before` is null for every other phase,
   * which records nothing.
   */
  private async recordReviewVerdict(
    executionId: string,
    taskFilePath: string,
    before: { badge: string; headings: number } | null,
  ): Promise<void> {
    if (before === null) return;
    let content: string;
    try {
      content = await fs.readFile(taskFilePath, 'utf8');
    } catch {
      return;
    }
    const badge = readStatusBadge(content);
    const verdict = badge === 'QA' ? 'promoted' : badge === 'In progress' ? 'failed' : null;
    if (!verdict || badge === before.badge) return;
    const headings = extractReviewVerdictHeadings(content);
    // Only a heading this review added carries this review's score.
    const added = headings.length > before.headings ? headings[0] : undefined;
    const confidence = added?.confidence ?? null;
    // The criteria of the callout that heading is in: met of total, none without a list.
    const criteria = added ? verdictCriteria(content, added) : null;
    const fingerprint = await this.reviewFingerprint(taskFilePath);
    this.writeExecution(executionId, (store) => {
      store.setReviewVerdict(
        executionId,
        verdict,
        confidence,
        fingerprint?.fingerprint ?? null,
        fingerprint?.paths ?? null,
      );
      store.setReviewCriteria(
        executionId,
        criteria ? criteria.filter((criterion) => criterion.verdict === 'met').length : null,
        criteria ? criteria.length : null,
      );
    });
  }

  /**
   * The fingerprint of the change a review judged, taken as its verdict is recorded. A Git read
   * that fails is logged and records none: the verdict still counts, and nothing halts.
   */
  private async reviewFingerprint(taskFilePath: string): Promise<ReviewFingerprintDetail | null> {
    try {
      return await this.treeFingerprint(taskFilePath);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(
        `[baymax] review fingerprint could not be computed (${taskFilePath}): ${message}`,
      );
      return null;
    }
  }

  /** The fingerprint of the tree that holds this report, as a review would record it. */
  private async treeFingerprint(taskFilePath: string): Promise<ReviewFingerprintDetail> {
    const repoRoot = await findGitRoot(path.dirname(taskFilePath));
    return computeReviewFingerprintDetail(repoRoot, {
      taskFile: taskFilePath,
      writeupFile: resolveCompanionWriteupPath(taskFilePath, repoRoot),
    });
  }

  /**
   * What finalize compares the tree with: the newer of the queue item's newest promoting review
   * and the newest approval of the task in this run that recorded a fingerprint. Null when neither
   * holds a fingerprint (a review from before fingerprints, or one whose Git read failed), which
   * finalizes as it always did.
   */
  private approvedFingerprint(
    item: QueueItemRecord,
  ): { fingerprint: string; paths: Record<string, string> | null; source: string } | null {
    // Run records that cannot be read are logged and stand for none, as every record read does: a
    // run whose records fail never wrote a fingerprint either, and finalizes as it always did.
    let review: ExecutionRecord | null = null;
    try {
      review = new ExecutionStore(this.options.db.getDatabase()).latestPromotedReview(item.queueId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(
        `[baymax] reviewed fingerprint could not be read (${item.queueId}): ${message}`,
      );
    }
    const approval = [...this.resolutions]
      .reverse()
      .find(
        (resolution) =>
          resolution.action === 'approve' &&
          resolution.taskId === item.id &&
          resolution.fingerprint,
      );
    const reviewedAt = review ? (review.endedAt ?? review.startedAt) : null;
    if (approval && (!reviewedAt || approval.timestamp >= reviewedAt)) {
      return {
        fingerprint: approval.fingerprint!,
        paths: approval.fingerprintPaths ?? null,
        source: 'the approval',
      };
    }
    if (review?.reviewFingerprint) {
      return {
        fingerprint: review.reviewFingerprint,
        paths: review.reviewFingerprintPaths,
        source: 'the passing review',
      };
    }
    return null;
  }

  /**
   * Before a finalize: the tree must be the one the passing review or the approval judged.
   * Returns what changed, or null when finalize may go on. A finalize that commits no bundle has
   * nothing to compare: one that resumes after its own recorded task commit (a failed push or
   * Done step, a stop), and one that finds nothing at all to commit.
   */
  private async changedSinceReview(
    item: QueueItemRecord,
    taskFilePath: string,
    repositoryPath: string,
  ): Promise<{ paths: string[]; source: string; perPath: boolean } | null> {
    const progress = this.finalizeProgress.get(repositoryPath);
    if (progress?.taskFilePath === taskFilePath && progress.taskCommitSha) return null;
    // Nothing at all differs from HEAD, the report included: the task commit was made without a
    // record (a stop during a long commit hook, a commit published or amended by hand). Finalize
    // has no bundle to commit and says so itself (NOTHING_TO_COMMIT). A tree where only the report
    // or the writeup still differs, with the reviewed code gone, is still compared and halts.
    if ((await this.dirtyPaths(repositoryPath)).size === 0) return null;
    const approved = this.approvedFingerprint(item);
    if (!approved) return null;
    const current = await this.treeFingerprint(taskFilePath);
    if (current.fingerprint === approved.fingerprint) return null;
    return {
      paths: changedFingerprintPaths(approved.paths, current.paths),
      source: approved.source,
      perPath: approved.paths !== null,
    };
  }

  /** The halt message for a tree that changed after review, naming at most 20 paths. */
  private changedSinceReviewMessage(
    changed: { paths: string[]; source: string; perPath: boolean },
    badgeWritten: boolean,
  ): string {
    const named = changed.paths.slice(0, 20).join(', ');
    const more = changed.paths.length > 20 ? ` and ${changed.paths.length - 20} more` : '';
    return (
      `The tree changed after ${changed.source}, so it is not the change that passed: ` +
      `${changed.paths.length > 0 ? `${named}${more}` : 'no path is named'}.` +
      (changed.perPath
        ? ''
        : ' The review predates per-path digests, so every path of the current change is named.') +
      ' Nothing was committed; ' +
      (badgeWritten
        ? 'the report is back In Review. Retry to review it again, or approve the tree as it stands.'
        : 'the report could not be set back to In Review, so set it by hand before a retry, or approve the tree as it stands.')
    );
  }

  /**
   * The failed reviews recorded for a queue item. A read that fails is logged and counts as
   * none: the headings in the report still count.
   */
  private recordedFailedReviews(queueId: string): number {
    try {
      return new ExecutionStore(this.options.db.getDatabase()).countFailedReviews(queueId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[baymax] failed review count could not be read (${queueId}): ${message}`);
      return 0;
    }
  }

  /**
   * The review rounds the owner granted a queue item past its limit. A read that fails is logged
   * and counts as none: the task halts at its pipeline's limit, as it would without a grant.
   */
  private grantedReviewRounds(queueId: string): number {
    try {
      return new QueueStore(this.options.db.getDatabase()).extraReviewRounds(queueId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[baymax] granted review rounds could not be read (${queueId}): ${message}`);
      return 0;
    }
  }

  /** Writes the halt a harness execution led to onto its record; a no-op when no harness ran. */
  private recordExecutionHalt(executionId: string | undefined, reason: string): void {
    if (!executionId) return;
    this.writeExecution(executionId, (store) => store.setHaltReason(executionId, reason));
  }

  /**
   * The token counts for a cost row. What the CLI reported in its usage event comes first. A run
   * read as events that reported no usage is always an estimate: its output holds tool results,
   * so a usage-looking line there is not the CLI's report. A CLI run in text mode prints its own
   * usage line, which the text parser reads (and estimates when there is none).
   */
  private phaseTokens(result: { stdout?: string } & ReportedUsage, harness: HarnessKind) {
    if (result.usage) return tokenUsageFromEvents(result.usage, harness);
    return result.renderedFromEvents
      ? estimateTokenUsage(result.stdout ?? '', harness)
      : parseTokenUsage(result.stdout ?? '', harness);
  }

  /**
   * Writes one cost_ledger row for a harness execution, attributed to the queued task. The
   * execution ID makes the write idempotent. A failed write is broadcast and never fails the run.
   */
  private recordPhaseCost(
    executionId: string,
    item: QueueItemRecord,
    taskFilePath: string,
    repositoryPath: string,
    phase: HarnessPhase,
    stageConfig: PipelineStageConfig | undefined,
    result: ({ stdout?: string; exitCode?: number } & ReportedUsage) | undefined,
  ): void {
    if (!stageConfig || !result) return;
    // exitCode -1 with no output: the runner's own pre-check stopped it before any harness ran.
    if (result.exitCode === -1 && !result.stdout) return;
    const harness = toHarnessKind(stageConfig.harness);
    try {
      recordExecutionCost({
        executionId,
        taskFile: path.relative(repositoryPath, taskFilePath).replaceAll(path.sep, '/'),
        milestone: item.milestoneId,
        projectId: this.status.projectId,
        phase,
        harness,
        model: stageConfig.model,
        billingMode: result.billingMode,
        reportedApiCostUsd: result.reportedApiCostUsd,
        tokens: this.phaseTokens(result, harness),
        db: this.options.db.getDatabase(),
        multiplexer: this.runBroadcaster(),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // Logged as well as broadcast: a broadcast reaches only sockets open right now.
      console.error(
        `[baymax] cost ledger write failed for execution ${executionId} (task ${item.id}, ${phase}): ${message}`,
      );
      this.broadcast({
        type: 'task:cost_error',
        timestamp: new Date().toISOString(),
        taskId: item.id,
        data: { executionId, phase, message },
      });
    }
  }

  /** The checks made after a phase: the project, the task file, and no commit by the agent. */
  private async assertPhaseLeftRepositorySafe(
    repositoryPath: string,
    href: string,
    taskFilePath: string,
    expectedHead: string,
  ): Promise<void> {
    await this.assertProjectStillRegistered(repositoryPath);
    await this.assertTaskFileStillContained(repositoryPath, href, taskFilePath);
    await this.assertHeadUnchanged(repositoryPath, expectedHead);
  }

  private async assertHeadUnchanged(repositoryPath: string, expectedHead: string): Promise<void> {
    const head = await readHead(repositoryPath);
    if (head !== expectedHead) {
      throw new UnauthorizedCommitError(
        `HEAD moved outside the active task's own commits (expected ${short(expectedHead)}, found ${short(head)})`,
      );
    }
  }

  /**
   * The HEAD the run expects after a refine. The skill publishes the report to main itself, one
   * docs-only commit per file, so those commits are the task's own and the run goes on from them.
   * Anything else leaves the expected HEAD where it was, for the check after the phase to halt on.
   * Baymax pushes only its own commits: one the refine left unpushed halts here, naming it.
   */
  private async acceptRefineCommits(
    repositoryPath: string,
    taskFilePath: string,
    expectedHead: string,
  ): Promise<string> {
    const head = await readHead(repositoryPath);
    if (head === expectedHead) return expectedHead;
    const commits = await this.refineCommits(repositoryPath, taskFilePath, expectedHead, head);
    if (!commits) return expectedHead;
    const { ahead } = await getRemoteDivergence(repositoryPath);
    const unpushed = commits.filter((sha) => ahead.includes(sha));
    if (unpushed.length > 0) {
      throw new UnauthorizedCommitError(
        `Refine left commit(s) ${unpushed.map(short).join(', ')} unpushed on main; push main, then retry`,
      );
    }
    return head;
  }

  /**
   * The commits from `from` to `to`, oldest first, when they are a straight line of commits that
   * each change only the task's report or a catalog page; otherwise null. An empty commit changes
   * nothing of the task's, so it is no refine commit.
   */
  private async refineCommits(
    repositoryPath: string,
    taskFilePath: string,
    from: string,
    to: string,
  ): Promise<string[] | null> {
    const report = path.relative(repositoryPath, taskFilePath).replaceAll(path.sep, '/');
    const { stdout } = await execGit(['rev-list', '--reverse', '--parents', `${from}..${to}`], {
      cwd: repositoryPath,
    });
    const commits: string[] = [];
    let parent = from;
    for (const line of stdout.split('\n').filter(Boolean)) {
      const [sha, ...parents] = line.split(' ');
      if (parents.length !== 1 || parents[0] !== parent) return null;
      const { stdout: changed } = await execGit(
        ['diff-tree', '--no-commit-id', '--name-only', '--no-renames', '-r', '-z', sha],
        { cwd: repositoryPath },
      );
      const files = changed.split('\0').filter(Boolean);
      if (files.length === 0) return null;
      if (files.some((file) => file !== report && !isCatalogPage(file))) return null;
      commits.push(sha);
      parent = sha;
    }
    return parent === to ? commits : null;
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
   * normal ahead rules instead of staying wedged. A published task commit with no Done commit
   * recorded and a report already Done at HEAD means the Done step was made by another route: the
   * task is finished and the record is cleared. A recorded Done commit is never skipped this way.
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
        this.setFinalizeProgress(repositoryPath, null);
        throw new UnauthorizedCommitError(
          `Recorded finalize commit ${short(sha)} for ${progress.taskFilePath} is on neither main nor origin/main;` +
            ' the record is cleared and the next retry or start follows the normal rules',
        );
      }
    }
    if (
      progress.doneCommitSha &&
      (await contains('refs/remotes/origin/main', progress.doneCommitSha))
    ) {
      this.setFinalizeProgress(repositoryPath, null);
      return;
    }
    if (
      !progress.taskCommitSha ||
      !(await contains('refs/remotes/origin/main', progress.taskCommitSha))
    ) {
      return;
    }
    if (
      !progress.doneCommitSha &&
      (await this.reportDoneAtHead(repositoryPath, progress.taskFilePath))
    ) {
      this.setFinalizeProgress(repositoryPath, null);
      return;
    }
    if (!progress.taskPushed) {
      this.setFinalizeProgress(repositoryPath, { ...progress, taskPushed: true });
    }
  }

  /**
   * True when the report's committed copy has the Done badge. The working tree does not count: a
   * stop during the Done step leaves an uncommitted Done that the next run must still commit. A
   * report HEAD does not hold counts as not Done.
   */
  private async reportDoneAtHead(repositoryPath: string, taskFilePath: string): Promise<boolean> {
    const report = path.relative(repositoryPath, taskFilePath).replaceAll(path.sep, '/');
    try {
      const { stdout } = await execGit(['cat-file', 'blob', `HEAD:${report}`], {
        cwd: repositoryPath,
      });
      return readStatusBadge(stdout) === 'Done';
    } catch {
      return false;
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
      signal: this.interruptController.signal,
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
    this.throwIfInterrupted();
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
    const pushed = await pushBranch(repositoryPath, {
      source: commits[commits.length - 1],
      timeoutMs: this.gitTimeouts().pushTimeoutMs,
      signal: this.interruptController.signal,
    });
    if (pushed.timedOut) {
      throw new FinalizeStepError(
        `${pushed.error}; unpushed commit(s) ${commits.map(short).join(', ')} stay local and the` +
          ` next queue run pushes them without a new commit. ${PUSH_TIMEOUT_ADVICE}`,
        'GIT_PUSH_FAILED',
      );
    }
    if (!pushed.success) {
      throw new FinalizeStepError(
        `Git push failed after ${pushed.attempts} attempt(s); unpushed commit(s) ${commits.map(short).join(', ')}` +
          ` stay local and the next queue run pushes them without a new commit: ${pushed.error}`,
        'GIT_PUSH_FAILED',
      );
    }
  }

  /** The project's own Git limits, read at each use so a change reaches a retry of a halted run. */
  private gitTimeouts(): { commitTimeoutMs?: number; pushTimeoutMs?: number } {
    const projectId = this.status.projectId;
    const project = projectId
      ? new ProjectStore(this.options.db.getDatabase()).getProject(projectId)
      : null;
    return {
      commitTimeoutMs: project?.commitTimeoutMs ?? undefined,
      pushTimeoutMs: project?.pushTimeoutMs ?? undefined,
    };
  }

  /** Resumes a push that failed on an earlier run, before any task is dispatched. */
  private async publishPendingCommits(repositoryPath: string): Promise<void> {
    const pending = this.unpublishedCommits(repositoryPath);
    if (pending.length === 0) return;
    const progress = this.finalizeProgress.get(repositoryPath)!;
    await this.publish(repositoryPath, pending);
    this.setFinalizeProgress(
      repositoryPath,
      progress.doneCommitSha ? null : { ...progress, taskPushed: true },
    );
  }

  private async finalize(
    taskFilePath: string,
    repositoryPath: string,
    href: string,
    item?: QueueItemRecord,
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
      this.throwIfInterrupted();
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
      const files = await this.validateDirtyBundle(taskFilePath, repositoryPath, item);
      if (files.length === 0) {
        throw new FinalizeStepError(
          'QA report has no uncommitted bundle to commit; if its task commit was already' +
            ' published, mark the report Done by hand',
          'NOTHING_TO_COMMIT',
        );
      }
      this.throwIfInterrupted();
      const committed = await executeAtomicCommitAndPush({
        taskFilePath,
        workingDirectory: repositoryPath,
        files,
        skipPush: true,
        commitTimeoutMs: this.gitTimeouts().commitTimeoutMs,
      });
      if (!committed.success || !committed.commitSha) {
        throw new FinalizeStepError(committed.message, committed.haltReason ?? 'GIT_COMMIT_FAILED');
      }
      progress = { taskFilePath, taskCommitSha: committed.commitSha, taskPushed: false };
      this.setFinalizeProgress(repositoryPath, progress);
    }
    if (!progress.taskPushed) {
      await this.publish(repositoryPath, [progress.taskCommitSha!]);
      progress = { ...progress, taskPushed: true };
      this.setFinalizeProgress(repositoryPath, progress);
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
    this.throwIfInterrupted();
    const done = await mutatePostPushDone({
      taskFilePath,
      workingDirectory: repositoryPath,
      multiplexer: this.runBroadcaster(),
      skipPush: true,
      commitTimeoutMs: this.gitTimeouts().commitTimeoutMs,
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
      this.setFinalizeProgress(repositoryPath, { ...progress, doneCommitSha: done.commitSha });
      await this.publish(repositoryPath, [done.commitSha]);
    }
    this.setFinalizeProgress(repositoryPath, null);
    return readHead(repositoryPath);
  }

  /** Every path Git reports as changed in the working tree or the index, untracked included. */
  private async dirtyPaths(repositoryPath: string): Promise<Set<string>> {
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
    return dirty;
  }

  /**
   * The task's bundle: the report, its writeup, the files the writeup declares, and every file the
   * task's own phases changed in this run, declared or not. Anything else changed outside the
   * drain cycle (by hand during a halt, or by another process) and halts the run as
   * `FOREIGN_GIT_CONFLICT`. Without the queue item, nothing is known to be the task's own.
   */
  private async validateDirtyBundle(
    taskFilePath: string,
    repositoryPath: string,
    item?: QueueItemRecord,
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
    for (const file of this.changedFilesOfTask(item).keys()) allowed.add(file);
    const dirty = await this.dirtyPaths(repositoryPath);
    const foreign = [...dirty].filter((file) => !allowed.has(file));
    if (foreign.length > 0) {
      throw new UnsafeBundleError(
        `Foreign working-tree changes outside the active task bundle: ${foreign.join(', ')}. ${CLEAR_WORKING_TREE_ADVICE}`,
      );
    }
    return [...dirty];
  }

  /**
   * A start needs a clean tree, except for the work of a task stopped earlier. The run takes the
   * queue from the top, so only the first unfinished task's own changes may stay.
   */
  private async assertTreeFitsStart(
    repositoryPath: string,
    first: QueueItemRecord | undefined,
  ): Promise<void> {
    const allowed = new Set(this.changedFilesOfTask(first).keys());
    if (first && allowed.size > 0) {
      const taskFile = await resolveTaskFile(repositoryPath, first.href);
      const inRepository = (file: string) =>
        path.relative(repositoryPath, file).replaceAll(path.sep, '/');
      allowed.add(inRepository(taskFile));
      allowed.add(inRepository(resolveCompanionWriteupPath(taskFile, repositoryPath)));
    }
    const foreign = [...(await this.dirtyPaths(repositoryPath))].filter(
      (file) => !allowed.has(file),
    );
    if (foreign.length > 0) {
      throw new Error(
        `Git working tree has uncommitted changes: ${foreign.join(', ')}. ${CLEAR_WORKING_TREE_ADVICE}`,
      );
    }
  }

  /** The paths this item's executions changed, each with the phases that did. */
  private changedFilesOfTask(item?: QueueItemRecord): Map<string, string[]> {
    if (!item) return new Map();
    try {
      return new ExecutionStore(this.options.db.getDatabase()).changedFilesOfQueueItem(
        item.queueId,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[baymax] changed files could not be read (${item.id}): ${message}`);
      return new Map();
    }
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

  /** The newest review verdict heading, for the halts an operator may approve past. */
  private async latestReview(
    taskFilePath: string,
    reason: string | undefined,
  ): Promise<string | undefined> {
    if (!isHumanApprovableHalt(reason)) return undefined;
    try {
      return extractReviewVerdictHeadings(await fs.readFile(taskFilePath, 'utf8'))[0]?.text;
    } catch {
      return undefined;
    }
  }

  private halt(
    message: string,
    reason: string,
    taskId?: string,
    extra: Partial<HaltEventPayload> = {},
  ): void {
    // An abort or stop owns the run's end state; a phase failing because it was killed is no halt.
    if (this.interruption || !this.isActive()) return;
    this.status.state = 'halted';
    this.status.message = message;
    this.haltEvent = this.haltSupervisor.triggerHalt({
      ...extra,
      message,
      reason,
      taskId,
      ...this.runFields(),
    });
    this.persist();
  }
}
