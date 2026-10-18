import fs from 'node:fs/promises';
import { findGitRoot } from '../catalog/git.js';
import type { DatabaseManager } from '../db/connection.js';
import { DrainRunStore } from '../db/drainRuns.js';
import { ProjectStore } from '../db/projects.js';
import { SettingsStore } from '../db/settings.js';
import { DrainCoordinator, DrainStartError, type DrainRunStatus } from './drainCoordinator.js';

export interface RunManagerOptions {
  db: DatabaseManager;
  /** Makes the coordinator of one project, with the daemon's options. */
  createCoordinator: () => DrainCoordinator;
  /**
   * A coordinator the caller made itself (tests): it then serves every project, and starts,
   * restore and stop behave as they did with a single coordinator.
   */
  single?: DrainCoordinator;
  /** The real path of the git root a directory is in (tests slow it down to widen a race). */
  repositoryRoot?: (directory: string) => Promise<string | null>;
}

/** A run that still holds its repository and a slot of the limit. */
const UNDER_WAY: ReadonlySet<DrainRunStatus['state']> = new Set(['running', 'paused', 'halted']);

/**
 * One queue run per repository: a coordinator for each project, each strictly serial on its own
 * repository's main, with a daemon-wide limit on how many projects have a run under way.
 */
export class RunManager {
  private readonly byProject = new Map<string, DrainCoordinator>();
  /** The coordinator the project-free routes show when no run has been started or restored. */
  private readonly idle: DrainCoordinator;
  /** The coordinator a run was last started or restored on. */
  private lastUsed: DrainCoordinator | null = null;
  /**
   * Starts still in their checks or their coordinator's start, in arrival order. Each holds a slot
   * of the limit for the starts that came after it, until its run has begun or it has failed.
   */
  private readonly inFlight: Array<{ ticket: number; projectId: string }> = [];
  private nextTicket = 0;
  /** Set when the daemon stops: no run starts after it. */
  private stopped = false;

  constructor(private readonly options: RunManagerOptions) {
    this.idle = options.single ?? options.createCoordinator();
  }

  /** A coordinator made after start-up, knowing the finalize commits recorded as unpushed. */
  private newCoordinator(): DrainCoordinator {
    const coordinator = this.options.createCoordinator();
    coordinator.loadFinalizeProgress();
    return coordinator;
  }

  /** True when one coordinator serves every project (a coordinator was passed in). */
  get isSingle(): boolean {
    return Boolean(this.options.single);
  }

  /** Every coordinator the manager holds, the idle default included. */
  get coordinators(): DrainCoordinator[] {
    return [...new Set([this.idle, ...this.byProject.values()])];
  }

  /** The coordinator of a project, made on first use. */
  coordinatorFor(projectId: string): DrainCoordinator {
    if (this.options.single) return this.options.single;
    let coordinator = this.byProject.get(projectId);
    if (!coordinator) {
      // The idle default takes the first project that has none, so no coordinator is left over.
      const idleIsFree = ![...this.byProject.values()].includes(this.idle);
      const idleProject = this.idle.getStatus().projectId;
      coordinator =
        idleIsFree && (idleProject === null || idleProject === projectId)
          ? this.idle
          : this.newCoordinator();
      this.byProject.set(projectId, coordinator);
    }
    return coordinator;
  }

  /**
   * The coordinator holding this project's run (under way or ended), or null when the project has
   * none. Never makes a coordinator: only a start does, so a control cannot create a run.
   */
  runOf(projectId: string): DrainCoordinator | null {
    const holds = (coordinator: DrainCoordinator | undefined): coordinator is DrainCoordinator =>
      coordinator?.getStatus().projectId === projectId;
    if (this.options.single) return holds(this.options.single) ? this.options.single : null;
    const mapped = this.byProject.get(projectId);
    if (holds(mapped)) return mapped;
    return this.coordinators.find(holds) ?? null;
  }

  /** The coordinator of each project that has a run, one per project. */
  runs(): DrainCoordinator[] {
    const projectIds = new Set(
      this.coordinators
        .map((coordinator) => coordinator.getStatus().projectId)
        .filter((projectId): projectId is string => Boolean(projectId)),
    );
    return [...projectIds].map((projectId) => this.runOf(projectId)!);
  }

  /** The coordinator whose run is under way for this project (or being started), if any. */
  runningCoordinatorFor(projectId: string): DrainCoordinator | null {
    return (
      this.coordinators.find(
        (coordinator) => coordinator.isRunning && coordinator.runningProjectId === projectId,
      ) ?? null
    );
  }

  /** Coordinators whose run holds its repository: running, paused or halted. */
  underWay(): DrainCoordinator[] {
    return this.coordinators.filter((coordinator) => {
      const status = coordinator.getStatus();
      return status.projectId !== null && UNDER_WAY.has(status.state);
    });
  }

  /**
   * The coordinator the routes that name no project act on: the run under way (the most recently
   * updated, by its record, when there are several), else the last one used, else the default.
   */
  current(): DrainCoordinator {
    if (this.options.single) return this.options.single;
    const underWay = this.underWay();
    if (underWay.length > 1) {
      const byRun = new Map(
        underWay.map((coordinator) => [coordinator.getStatus().runId, coordinator]),
      );
      for (const run of new DrainRunStore(this.options.db.getDatabase()).unfinished()) {
        const coordinator = byRun.get(run.id);
        if (coordinator) return coordinator;
      }
    }
    return underWay[0] ?? this.lastUsed ?? this.idle;
  }

  /** Records which coordinator the owner acted on last, for `current()`. */
  touch(coordinator: DrainCoordinator): void {
    this.lastUsed = coordinator;
  }

  /** True while an agent of any run is at work on a phase or a reply. */
  isHarnessRunning(): boolean {
    return this.coordinators.some((coordinator) => coordinator.isHarnessRunning());
  }

  /** Starts a project's queue, after the repository lock and the limit. */
  async start(projectId: string): Promise<DrainRunStatus> {
    if (this.stopped) throw new DrainStartError('The daemon is stopping', 503);
    if (this.options.single) {
      const status = await this.options.single.start(projectId);
      this.touch(this.options.single);
      return status;
    }
    // Counted from here, before any await, so two starts at once cannot both take the last slot.
    const mine = { ticket: this.nextTicket++, projectId };
    this.inFlight.push(mine);
    try {
      return await this.startChecked(projectId, mine.ticket);
    } finally {
      this.inFlight.splice(this.inFlight.indexOf(mine), 1);
    }
  }

  private async startChecked(projectId: string, ticket: number): Promise<DrainRunStatus> {
    const project = new ProjectStore(this.options.db.getDatabase()).getProject(projectId);
    if (!project) throw new DrainStartError(`Unknown project ID: ${projectId}`, 404);
    const coordinator = this.coordinatorFor(projectId);
    // Every await happens here, before the checks: a run that begins meanwhile is then either
    // under way or still in `inFlight` when the checks below read them.
    const roots = await this.repositoryRoots(project.path, coordinator);

    // From here to the coordinator's own start nothing awaits, so no run can begin in between.
    if (this.stopped) throw new DrainStartError('The daemon is stopping', 503);
    const blocker = this.blocker(projectId, coordinator, roots, ticket);
    if (blocker) throw new DrainStartError(blocker, 409);

    const status = await coordinator.start(projectId);
    this.touch(coordinator);
    return status;
  }

  /**
   * Whether a project's queue could start now, and if not, why: the same repository lock and limit
   * a start checks, with the same sentences. A project whose own run is under way cannot start, and
   * has no reason (its run's controls apply). Advisory: a start makes the checks again. Makes no
   * coordinator. Null when the project is unknown.
   */
  async startAvailability(
    projectId: string,
  ): Promise<{ canStart: boolean; reason: string | null } | null> {
    const project = new ProjectStore(this.options.db.getDatabase()).getProject(projectId);
    if (!project) return null;
    if (this.stopped) return { canStart: false, reason: 'The daemon is stopping' };
    const own = this.runOf(projectId);
    if (own && UNDER_WAY.has(own.getStatus().state)) return { canStart: false, reason: null };
    if (this.options.single) {
      const single = this.options.single;
      const running = single.getStatus();
      return single.isRunning && running.projectId && running.projectId !== projectId
        ? {
            canStart: false,
            reason: `A queue run is already active for project ${this.projectName(running.projectId)}`,
          }
        : { canStart: true, reason: null };
    }
    const roots = await this.repositoryRoots(project.path, own);
    // Every start still in its checks counts, as for a start that arrives now.
    const reason = this.blocker(projectId, own, roots, Number.POSITIVE_INFINITY);
    return { canStart: reason === null, reason };
  }

  /** A project as the start's messages name it: `"name" (id)`. */
  private projectName(id: string | null): string {
    const record = id ? new ProjectStore(this.options.db.getDatabase()).getProject(id) : null;
    return record ? `"${record.name}" (${record.id})` : `"${id}"`;
  }

  /** The git root of a project's path, and of each other run's repository, read once each. */
  private async repositoryRoots(
    projectPath: string,
    coordinator: DrainCoordinator | null,
  ): Promise<{ root: string | null; of: Map<string, string | null> }> {
    const rootOf = this.options.repositoryRoot ?? gitRoot;
    const root = await rootOf(projectPath);
    const of = new Map<string, string | null>();
    for (;;) {
      const unknown = this.underWay()
        .filter((candidate) => candidate !== coordinator)
        .map((other) => other.getStatus().repositoryPath)
        .filter((otherPath): otherPath is string => Boolean(otherPath) && !of.has(otherPath!));
      if (unknown.length === 0) break;
      for (const otherPath of unknown) of.set(otherPath, await rootOf(otherPath));
    }
    return { root, of };
  }

  /**
   * Why a project's queue may not start now: another run holds its repository, or the limit on
   * running projects is reached. Null when it may. Nothing here awaits.
   */
  private blocker(
    projectId: string,
    coordinator: DrainCoordinator | null,
    roots: { root: string | null; of: Map<string, string | null> },
    ticket: number,
  ): string | null {
    const others = this.underWay().filter((candidate) => candidate !== coordinator);
    // One run per repository: another project's run on the same git root holds it.
    for (const other of others) {
      const otherPath = other.getStatus().repositoryPath;
      if (otherPath && roots.root && roots.of.get(otherPath) === roots.root) {
        return `Repository ${roots.root} is held by the queue run of project ${this.projectName(other.getStatus().projectId)}`;
      }
    }
    const limit = new SettingsStore(this.options.db.getDatabase()).maxRunningProjects;
    // Starts of other projects that arrived first and have not begun their run hold a slot too:
    // the earlier start wins, as with a single coordinator.
    const underWayProjects = new Set(others.map((other) => other.getStatus().projectId));
    const earlier = [
      ...new Set(
        this.inFlight
          .filter(
            (start) =>
              start.ticket < ticket &&
              start.projectId !== projectId &&
              !underWayProjects.has(start.projectId),
          )
          .map((start) => start.projectId),
      ),
    ];
    if (others.length + earlier.length >= limit && !coordinator?.isRunning) {
      const holding = [
        ...others.map((other) => this.projectName(other.getStatus().projectId)),
        ...earlier.map((id) => this.projectName(id)),
      ];
      const reached = `The limit of ${limit} running project${limit === 1 ? '' : 's'} is reached`;
      return limit === 1 && holding.length === 1
        ? `A queue run is already active for project ${holding[0]}`
        : `${reached}: ${holding.join(', ')}`;
    }
    return null;
  }

  /**
   * Brings back every unfinished run into its project's coordinator. With none, the default
   * restores the newest run of any project, so a finished run still shows after a restart.
   */
  restore(): void {
    if (this.options.single) {
      this.options.single.restore();
      return;
    }
    const unfinished = new DrainRunStore(this.options.db.getDatabase()).unfinished();
    // Newest first: each project's newest unfinished run is the one its coordinator holds.
    const restored = new Set<string>();
    for (const run of unfinished) {
      if (restored.has(run.projectId)) continue;
      restored.add(run.projectId);
      this.coordinatorFor(run.projectId).restore(run.projectId);
    }
    if (restored.size === 0) {
      this.idle.restore();
      const projectId = this.idle.getStatus().projectId;
      if (projectId) this.byProject.set(projectId, this.idle);
      return;
    }
    this.lastUsed = this.coordinatorFor(unfinished[0]!.projectId);
  }

  /** Stops every run: harnesses die, and no further Git step is taken. */
  async shutdown(): Promise<void> {
    this.stopped = true;
    await Promise.all(this.coordinators.map((coordinator) => coordinator.shutdown()));
  }
}

/** The real path of the git root a path is in; the path itself when it is not in one. */
async function gitRoot(directory: string): Promise<string | null> {
  try {
    // Through execGit: the project's time limit for read-only Git calls, and a plain locale.
    return await fs.realpath(await findGitRoot(directory));
  } catch {
    try {
      return await fs.realpath(directory);
    } catch {
      return null;
    }
  }
}
