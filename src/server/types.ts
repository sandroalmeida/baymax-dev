import type { ModelVerificationOptions } from '../supervisor/modelVerification.js';
import type { ModelDiscoveryOptions } from '../supervisor/modelDiscovery.js';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import type { DatabaseManager } from '../db/connection.js';
import type { HaltSupervisor } from '../orchestrator/haltSupervisor.js';
import type {
  DrainCoordinator,
  DrainCoordinatorOptions,
} from '../orchestrator/drainCoordinator.js';
import type { RunManager } from '../orchestrator/runManager.js';
import type { HarnessEvent, ProcessSupervisor } from '../supervisor/index.js';
import type { DaemonConfig } from '../types/index.js';
import type { TerminalMultiplexer } from './ws/terminal.js';

declare module 'fastify' {
  interface FastifyInstance {
    db?: DatabaseManager;
    supervisor?: ProcessSupervisor;
    haltSupervisor?: HaltSupervisor;
    drainCoordinator?: DrainCoordinator;
    /** One coordinator per project; set whenever the daemon has a database. */
    runManager?: RunManager;
    multiplexer?: TerminalMultiplexer;
    modelDiscovery?: ModelDiscoveryOptions;
    modelVerification?: ModelVerificationOptions;
    skillAlignment?: SkillAlignmentOptions;
  }
}

/** Where align reads and writes. Tests point both at temporary folders. */
export interface SkillAlignmentOptions {
  /** The home directory the agents' skill folders are under; `getAgentsHomeDir()` when left out. */
  homeDir?: string;
  /** Where replaced files are copied first; `$BAYMAX_HOME/skill-backups` when left out. */
  backupDir?: string;
}

export interface ServerOptions {
  host?: string;
  port?: number;
  dbPath?: string;
  db?: DatabaseManager;
  supervisor?: ProcessSupervisor;
  haltSupervisor?: HaltSupervisor;
  drainCoordinator?: DrainCoordinator;
  /**
   * Options merged into every coordinator the daemon makes for a project (tests set an adapter
   * factory and a finalize here to run several projects on test harnesses).
   */
  coordinatorOptions?: Partial<DrainCoordinatorOptions>;
  multiplexer?: TerminalMultiplexer;
  logger?: boolean | FastifyBaseLogger | Record<string, unknown>;
  docsRoot?: string;
  /** Options for every live check the daemon runs (`/api/live-check`); tests point it elsewhere. */
  liveCheck?: import('../verification/liveCheck.js').LiveCheckOptions;
  uiDistRoot?: string;
  /**
   * Model catalog discovery sources. When set, the daemon refreshes the catalog in the
   * background once it listens by default; automaticRefresh:false explicitly opts out. The refresh
   * endpoint always uses these sources, or the defaults.
   */
  modelDiscovery?: ModelDiscoveryOptions;
  /** How registering or verifying a model runs its test call (tests inject an adapter). */
  modelVerification?: ModelVerificationOptions;
  /** Where align finds the agents' skill folders and keeps its backups. */
  skillAlignment?: SkillAlignmentOptions;
}

export interface StandardErrorPayload {
  error: {
    code: string;
    message: string;
    statusCode: number;
  };
}

export interface DaemonServerInstance {
  app: FastifyInstance;
  db: DatabaseManager;
  supervisor?: ProcessSupervisor;
  haltSupervisor?: HaltSupervisor;
  drainCoordinator?: DrainCoordinator;
  config: DaemonConfig;
  isRunning: boolean;
  start: () => Promise<string>;
  stop: () => Promise<void>;
}

export type HealthStatus = 'ok' | 'degraded';
export type DatabaseStatus = 'connected' | 'error' | 'disconnected';

export interface HealthResponse {
  status: HealthStatus;
  version: string;
  uptimeSeconds: number;
  dbStatus: DatabaseStatus;
  timestamp: string;
}

export const APP_VERSION = '0.1.0';

export type TerminalFrameType =
  | 'task:stage_start'
  | 'task:stdout'
  | 'task:stderr'
  | 'task:event'
  | 'task:error'
  | 'task:stage_complete'
  | 'task:halt'
  | 'task:halted'
  | 'task:resumed'
  | 'task:skipped'
  | 'queue:aborted'
  | 'terminal:connected'
  | 'terminal:subscribed'
  | 'terminal:unsubscribed'
  | 'pong'
  | string;

export interface TerminalFrame<T = unknown> {
  type: TerminalFrameType;
  timestamp: string;
  processId?: string;
  taskId?: string;
  /** The harness execution an output frame belongs to. */
  executionId?: string;
  /** The project of the run that broadcast the frame; unset outside a run. */
  projectId?: string;
  /** The run that broadcast the frame; unset outside a run. */
  runId?: string;
  /**
   * The frame's line number in that execution's transcript. A frame without one is not a
   * transcript line (the readable text of an event-mode run repeats its event).
   */
  seq?: number;
  chunk?: string;
  data?: T;
}

export interface TerminalStdoutPayload {
  chunk: string;
}

export interface TerminalStderrPayload {
  chunk: string;
}

/** One structured step of a harness run; `task:stdout` carries the same step as readable text. */
export interface TerminalEventPayload {
  event: HarnessEvent;
}

export interface TerminalErrorPayload {
  message: string;
  code?: string;
}

export interface TerminalStageStartPayload {
  taskFile: string;
  phase: string;
  harness: string;
  model?: string;
}

export interface TerminalStageCompletePayload {
  exitCode: number | null;
  signal?: NodeJS.Signals | null;
  newDiskBadge?: string;
  durationMs?: number;
}

export interface TerminalHaltPayload {
  reason: string;
  message?: string;
  taskId?: string;
  taskFile?: string;
  processId?: string;
  timestamp?: string;
  error?: string;
  exitCode?: number;
  failedRounds?: number;
  maxReworkRounds?: number;
  clarificationQuestions?: string[];
  /** The summary the agent ended its run with. */
  agentSummary?: string;
  /** What the agent asked the owner; shown, not answered through Clarify. */
  agentQuestions?: string[];
  foreignFiles?: string[];
  details?: unknown;
  metadata?: Record<string, unknown>;
}

export interface TerminalClientMessage {
  action?: 'subscribe' | 'unsubscribe' | 'ping' | string;
  type?: 'subscribe' | 'unsubscribe' | 'ping' | string;
  processId?: string;
  taskId?: string;
  /** Keeps only frames of this project (a frame naming no project still passes). */
  projectId?: string;
  /** Keeps only frames of this run (a frame naming no run still passes). */
  runId?: string;
}
