import React, { useState } from 'react';
import { displayTaskId } from './taskId.js';
import { Layout } from './components/Layout.js';
import { NavigationTab, ProjectOption } from './components/Header.js';
import {
  CatalogStagingDrawer,
  CatalogDrawerTask,
  CatalogDrawerIssue,
  CatalogDrawerMilestone,
} from './components/CatalogStagingDrawer.js';
import {
  GitTimeouts,
  ProjectRegistryView,
  RegisteredProject,
} from './components/ProjectRegistryView.js';
import { QueueTable, QueuedTaskItem, PipelineOption } from './components/QueueTable.js';
import {
  QueueControls,
  QueueControlManager,
  QueueExecutionState,
} from './components/QueueControls.js';
import { CockpitHeader, CockpitLifecyclePhase } from './components/CockpitHeader.js';
import { TerminalConsole } from './components/TerminalConsole.js';
import { EmergencyControls } from './components/EmergencyControls.js';
import { HaltModal, HaltModalData, HaltResolutionAction } from './components/HaltModal.js';
import { TaskIframeViewer, TaskIframeViewerTarget } from './components/TaskIframeViewer.js';
import { ReviewHistoryDrawer, ReviewHistory } from './components/ReviewHistoryDrawer.js';
import { RunDetailsView } from './components/RunDetailsView.js';
import {
  HarnessRegistryView,
  HarnessProbeResult,
  HomeLabServerHealth,
} from './components/HarnessRegistryView.js';
import { CostBreakdownView } from './components/CostBreakdownView.js';
import { PipelineListView } from './components/PipelineListView.js';
import { SkillListView } from './components/SkillListView.js';
import type { SkillsLeaveGuard } from './components/SkillPage.js';
import { ModelPricesView } from './components/ModelPricesView.js';
import type { CostViewMode } from './components/CostToggle.js';
import type { CombinedCostSummaryResponse } from './types/cost.js';
import type { TerminalFrame } from './types/websocket.js';
import { runProjectScoped } from './queueProjectScope.js';
import { submitHaltResolution, type HaltResolutionOutcome } from './haltResolution.js';
import { checkReply, isReplyHalt, type ReplyAvailability } from './replyAvailability.js';
import { MAX_TERMINAL_FRAMES, useTerminalSocket } from './hooks/useTerminalSocket.js';
import {
  RUN_POLL_INTERVAL_MS,
  fetchRunSnapshot,
  fetchStartAvailability,
  projectRunPath,
  requestServerStart,
  toCockpitPhase,
  toQueueState,
  type ServerRunSnapshot,
  type ServerRunStatus,
  type StartAvailability,
} from './serverRunState.js';
import { RunChip } from './components/RunChip.js';
import { RunningProjectsSettings } from './components/RunningProjectsSettings.js';

export interface AppProps {
  /** WebSocket implementation for the terminal socket; `null` keeps the socket closed. */
  WebSocketClass?: typeof WebSocket | null;
  initialTitle?: string;
  initialTab?: NavigationTab;
  initialProject?: string;
  projects?: ProjectOption[];
  initialHaltModalOpen?: boolean;
  initialHaltData?: HaltModalData;
  initialPhase?: CockpitLifecyclePhase;
  initialReworkRound?: number;
  initialTerminalFrames?: TerminalFrame[];
  initialSelectedTask?: TaskIframeViewerTarget | CatalogDrawerTask | QueuedTaskItem | null;
  initialTaskViewerExpanded?: boolean;
  initialReviewHistoryOpen?: boolean;
  initialReviewHistory?: ReviewHistory | null;
  initialCliHarnesses?: HarnessProbeResult[];
  initialHomelabServers?: HomeLabServerHealth[];
  initialCostData?: CombinedCostSummaryResponse | null;
  initialCostViewMode?: CostViewMode;
}

/** A saved pipeline preset as `GET /api/pipelines` returns it. */
interface PipelinePreset {
  id: string;
  name: string;
  description?: string;
  isDefault?: boolean;
  maxReviewRounds?: number;
  refine?: PipelineStage;
  implement?: PipelineStage;
  review?: PipelineStage;
  rework?: PipelineStage;
}

interface PipelineStage {
  harness: string;
  model: string;
  effort?: string;
}

/**
 * The review round limit shown for a task: a started task's pipeline copy wins, then the
 * pipeline the queued task is assigned to, then the drain's default of 3.
 */
export function reviewRoundLimitFor(
  taskId: string | undefined,
  queued: QueuedTaskItem[],
  presets: Array<{ id: string; maxReviewRounds?: number }>,
): number {
  const task = taskId ? queued.find((item) => item.id === taskId) : undefined;
  return (
    task?.pipelineSnapshot?.maxReviewRounds ??
    presets.find((preset) => preset.id === task?.assignedPipeline)?.maxReviewRounds ??
    3
  );
}

/** Server frames that mean the run moved; each triggers a snapshot refresh. */
const RUN_EVENT_FRAMES = new Set([
  'task:stage_start',
  'task:stage_complete',
  'task:halt',
  'task:resumed',
  'task:skipped',
  'task:completed',
  'queue:aborted',
]);

/** The terminal keeps the newest frames only, so a long run stays bounded. */
export function boundFrames(frames: TerminalFrame[]): TerminalFrame[] {
  return frames.length > MAX_TERMINAL_FRAMES
    ? frames.slice(frames.length - MAX_TERMINAL_FRAMES)
    : frames;
}

async function responseError(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { error?: { message?: string } };
    return body.error?.message ?? `Request failed (${response.status})`;
  } catch {
    return `Request failed (${response.status})`;
  }
}

/**
 * Discovery issues from the catalog response. A daemon built before #M6.3·5 (still running after a
 * rebuild) sends bare strings, and the UI test fake sends none; keep only usable entries.
 */
function catalogIssuesFrom(warnings: unknown[] | undefined): CatalogDrawerIssue[] {
  return (warnings ?? []).flatMap((warning): CatalogDrawerIssue[] => {
    if (typeof warning === 'string') return [{ kind: 'unknown', files: [], message: warning }];
    const issue = warning as Partial<CatalogDrawerIssue> | null;
    if (!issue || typeof issue.message !== 'string') return [];
    return [
      {
        kind: typeof issue.kind === 'string' ? issue.kind : 'unknown',
        files: Array.isArray(issue.files) ? issue.files : [],
        id: issue.id,
        message: issue.message,
      },
    ];
  });
}

export function App({
  WebSocketClass = typeof WebSocket !== 'undefined' ? WebSocket : null,
  initialTitle = 'Baymax',
  initialTab = 'cockpit',
  initialProject = '',
  projects,
  initialHaltModalOpen = false,
  initialHaltData,
  initialPhase = 'refine',
  initialReworkRound = 0,
  initialTerminalFrames,
  initialSelectedTask = null,
  initialTaskViewerExpanded = false,
  initialReviewHistoryOpen = false,
  initialReviewHistory,
  initialCliHarnesses,
  initialHomelabServers,
  initialCostData = null,
  initialCostViewMode,
}: AppProps): React.JSX.Element {
  const [activeTab, setActiveTab] = useState<NavigationTab>(initialTab);
  /** Set by the Skills tab while it is shown: it asks before a changed skill form is discarded. */
  const skillsLeaveGuard = React.useRef<SkillsLeaveGuard | null>(null);
  /**
   * Takes the Skills tab away with `go`: at once, or after the owner agreed to discard a form.
   * The ref says whether the tab is shown now; the tab clears it when it goes.
   */
  const leavingSkills = (go: () => void) => {
    const guard = skillsLeaveGuard.current;
    if (guard) guard(go);
    else go();
  };
  // The task whose run details page is open; it is shown in place of the current tab's content.
  const [runDetailsTask, setRunDetailsTask] = useState<{
    id: string;
    title?: string;
    /** The execution whose output is open when the page opens. */
    outputOf?: string;
  } | null>(null);
  const [activeProjectId, setActiveProjectId] = useState<string>(initialProject);
  const activeProjectIdRef = React.useRef(initialProject);
  activeProjectIdRef.current = activeProjectId;
  const selectActiveProject = (projectId: string) => {
    activeProjectIdRef.current = projectId;
    setActiveProjectId(projectId);
  };
  const [registeredProjects, setRegisteredProjects] = useState<RegisteredProject[]>(() =>
    (projects ?? []).map((project) => ({
      ...project,
      path: '',
      isActive: project.id === initialProject,
    })),
  );
  const [projectBusy, setProjectBusy] = useState(false);
  const [projectError, setProjectError] = useState<string | null>(null);
  const [catalogMilestones, setCatalogMilestones] = useState<CatalogDrawerMilestone[]>([]);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [catalogIssues, setCatalogIssues] = useState<CatalogDrawerIssue[]>([]);
  const [queueError, setQueueError] = useState<string | null>(null);
  /** The skills a refused start named, with the message they came with: links under that message. */
  const [refusedSkills, setRefusedSkills] = useState<{ message: string; keys: string[] } | null>(
    null,
  );
  /** A skill the Skills tab is asked to open, until the tab takes the request. */
  const [skillToOpen, setSkillToOpen] = useState<{ key: string; id: number } | null>(null);
  // Bumped when the server run finishes a task or changes state, so the rows reload their disk status.
  const [queueReloadToken, setQueueReloadToken] = useState(0);
  const [queueBusy, setQueueBusy] = useState(false);
  const [pipelineOptions, setPipelineOptions] = useState<PipelineOption[]>([]);
  const [pipelinePresets, setPipelinePresets] = useState<PipelinePreset[]>([]);
  // Bumped when the Pipelines tab changes a pipeline, so the queue's pipeline options reload.
  const [pipelinesReloadToken, setPipelinesReloadToken] = useState(0);
  // Bumped each time the catalog drawer opens, so it shows the badges as they are on disk now.
  const [catalogReloadToken, setCatalogReloadToken] = useState(0);
  const [isDrawerOpen, setIsDrawerOpen] = useState<boolean>(false);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const openCatalogDrawer = () => {
    setCatalogReloadToken((token) => token + 1);
    setIsDrawerOpen(true);
  };
  const [stagedTasks, setStagedTasks] = useState<QueuedTaskItem[]>([]);
  const queueCount = stagedTasks.length;

  React.useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await fetch('/api/pipelines', { signal: controller.signal });
        if (!response.ok) throw new Error(await responseError(response));
        const body = (await response.json()) as { data: PipelinePreset[] };
        setPipelinePresets(body.data);
        setPipelineOptions(body.data.map((pipeline) => ({ id: pipeline.id, name: pipeline.name })));
      } catch {
        // The Pipelines tab reports its own load errors; the queue keeps its last options.
      }
    })();
    return () => controller.abort();
  }, [pipelinesReloadToken]);

  React.useEffect(() => {
    if (!activeProjectId) {
      setStagedTasks([]);
      return;
    }
    const controller = new AbortController();
    setQueueBusy(true);
    setQueueError(null);
    void (async () => {
      try {
        const response = await fetch(
          `/api/queue?projectId=${encodeURIComponent(activeProjectId)}`,
          { signal: controller.signal },
        );
        if (!response.ok) throw new Error(await responseError(response));
        const body = (await response.json()) as { data: { items: QueuedTaskItem[] } };
        setStagedTasks(body.data.items);
      } catch (error) {
        if (!controller.signal.aborted) {
          setStagedTasks([]);
          setQueueError(error instanceof Error ? error.message : String(error));
        }
      } finally {
        if (!controller.signal.aborted) setQueueBusy(false);
      }
    })();
    return () => controller.abort();
  }, [activeProjectId, queueReloadToken]);

  React.useEffect(() => {
    if (projects !== undefined) return;
    const controller = new AbortController();
    setProjectBusy(true);
    void (async () => {
      try {
        const response = await fetch('/api/projects', { signal: controller.signal });
        if (!response.ok) throw new Error(await responseError(response));
        const body = (await response.json()) as {
          data: { projects: RegisteredProject[]; activeProjectId: string | null };
        };
        setRegisteredProjects(body.data.projects);
        selectActiveProject(body.data.activeProjectId ?? '');
        setProjectError(null);
      } catch (error) {
        if (!controller.signal.aborted) {
          setProjectError(error instanceof Error ? error.message : String(error));
        }
      } finally {
        if (!controller.signal.aborted) setProjectBusy(false);
      }
    })();
    return () => controller.abort();
  }, [projects]);

  React.useEffect(() => {
    if (!activeProjectId) {
      setCatalogMilestones([]);
      setCatalogIssues([]);
      setCatalogLoading(false);
      return;
    }
    const controller = new AbortController();
    setCatalogMilestones([]);
    setCatalogIssues([]);
    setCatalogError(null);
    setCatalogLoading(true);
    void (async () => {
      try {
        const response = await fetch(
          `/api/projects/${encodeURIComponent(activeProjectId)}/catalogs`,
          {
            signal: controller.signal,
          },
        );
        if (!response.ok) throw new Error(await responseError(response));
        const body = (await response.json()) as {
          data: {
            catalog: {
              milestones: Array<{
                groups: Array<{
                  id: string;
                  title: string;
                  deps?: string;
                  tasks: Array<{
                    id: string;
                    title: string;
                    status: string;
                    type: string;
                    href: string;
                  }>;
                }>;
              }>;
              warnings?: unknown[];
            };
          };
        };
        const milestones = body.data.catalog.milestones.flatMap((milestone) =>
          milestone.groups.map((group) => ({
            id: group.id,
            title: group.title,
            deps: group.deps,
            tasks: group.tasks.map((task) => ({
              ...task,
              milestoneId: group.id,
              milestoneTitle: group.title,
              groupId: group.id,
              groupTitle: group.title,
            })),
          })),
        );
        setCatalogMilestones(milestones);
        setCatalogIssues(catalogIssuesFrom(body.data.catalog.warnings));
        setCatalogError(null);
      } catch (error) {
        if (!controller.signal.aborted) {
          setCatalogMilestones([]);
          setCatalogIssues([]);
          setCatalogError(error instanceof Error ? error.message : String(error));
        }
      } finally {
        if (!controller.signal.aborted) setCatalogLoading(false);
      }
    })();
    return () => controller.abort();
  }, [activeProjectId, catalogReloadToken]);

  // Run state starts idle; the daemon's snapshot is the only thing that moves it.
  const [queueState, setQueueState] = useState<QueueExecutionState>('idle');
  const [haltReason, setHaltReason] = useState<string | null>(null);
  const [isHaltModalOpen, setIsHaltModalOpen] = useState<boolean>(initialHaltModalOpen);
  const [haltModalData, setHaltModalData] = useState<HaltModalData | null>(initialHaltData ?? null);
  const [isResolvingHalt, setIsResolvingHalt] = useState<boolean>(false);
  const [haltResolveError, setHaltResolveError] = useState<string | null>(null);
  // The halt holding the run. The modal keeps the last halt's data after the run moves on.
  const currentHalt = queueState === 'halted' ? haltModalData : null;
  // Whether that halt can be answered in the agent's own session; null until the daemon's
  // records say, and for a halt a reply does not answer.
  const [replyCheck, setReplyCheck] = useState<ReplyAvailability | null>(null);
  React.useEffect(() => {
    setReplyCheck(null);
    if (!currentHalt?.taskId || !isReplyHalt(currentHalt.reason)) return;
    if (typeof window === 'undefined' || typeof window.fetch !== 'function') return;
    let current = true;
    void checkReply(currentHalt, activeProjectId, window.fetch.bind(window)).then((check) => {
      if (current) setReplyCheck(check);
    });
    return () => {
      current = false;
    };
  }, [currentHalt, activeProjectId]);
  const [selectedTask, setSelectedTask] = useState<
    TaskIframeViewerTarget | CatalogDrawerTask | QueuedTaskItem | null
  >(initialSelectedTask);
  const [isReviewHistoryOpen, setIsReviewHistoryOpen] = useState<boolean>(initialReviewHistoryOpen);
  const [activeTaskIndex, setActiveTaskIndex] = useState<number>(0);
  const [currentPhase, setCurrentPhase] = useState<CockpitLifecyclePhase>(initialPhase);
  const [reworkRound, setReworkRound] = useState<number>(initialReworkRound);
  const [terminalFrames, setTerminalFrames] = useState<TerminalFrame[]>(
    initialTerminalFrames ?? [],
  );

  const queueControlManager = React.useMemo(
    () =>
      new QueueControlManager({
        state: 'idle',
        totalTasks: stagedTasks.length,
        currentTaskIndex: 0,
        activeTask: stagedTasks[0] || null,
      }),
    [],
  );

  // Sync manager with updated task list and callbacks
  React.useEffect(() => {
    queueControlManager.updateOptions({
      totalTasks: stagedTasks.length,
      activeTask: stagedTasks[activeTaskIndex] || null,
      // Start asks the daemon; the run shows up only once a snapshot reports it.
      onRequestStart: () => {
        void startServerRun();
      },
      // Pause and Resume ask the daemon too; the snapshot, not the click, changes the state.
      onRequestPause: () => {
        void sendRunControl('pause');
      },
      onRequestResume: () => {
        void sendRunControl('resume');
      },
      // Reset over a daemon halt resolves it in the cockpit, where the halt dialog lives.
      onRequestReset: () => {
        setActiveTab('cockpit');
        handleResetHalt();
      },
      onClear: () => {
        const projectId = activeProjectId;
        setQueueState('idle');
        setActiveTaskIndex(0);
        setStagedTasks([]);
        setCurrentPhase('refine');
        setReworkRound(0);
        setTerminalFrames([]);
        void runProjectScoped(
          projectId,
          () => activeProjectIdRef.current,
          async () => {
            const response = await fetch(`/api/queue?projectId=${encodeURIComponent(projectId)}`, {
              method: 'DELETE',
            });
            if (!response.ok) throw new Error(await responseError(response));
          },
          () => {
            setQueueError(null);
          },
          (error) => {
            setQueueError(error instanceof Error ? error.message : String(error));
            setStagedTasks(stagedTasks);
          },
        );
      },
      onComplete: () => {
        setQueueState('completed');
        setCurrentPhase('qa');
      },
      onHalt: (reason) => {
        setQueueState('halted');
        const haltMsg = reason || 'Execution halted';
        setHaltReason(haltMsg);
        setHaltModalData({
          taskId: stagedTasks[activeTaskIndex]?.id,
          reason: 'REWORK_LIMIT_EXCEEDED',
          message: haltMsg,
          timestamp: new Date().toISOString(),
        });
        setIsHaltModalOpen(true);
      },
    });
  }, [stagedTasks, activeTaskIndex, activeProjectId, queueControlManager]);

  // Subscribe to queue control manager changes
  React.useEffect(() => {
    const unsub = queueControlManager.onChange(() => {
      setQueueState(queueControlManager.getState());
      setActiveTaskIndex(queueControlManager.getCurrentIndex());
    });
    return unsub;
  }, [queueControlManager]);

  // The last halt the cockpit opened the modal for, so a refresh does not reopen a dismissed one.
  const shownHaltRef = React.useRef<string | null>(null);
  // The run progress the rows were last loaded for.
  const runProgressRef = React.useRef<string | null>(null);
  // The task the server run is on: null while it has not dispatched one, undefined before the
  // first snapshot (props-only renders keep their initial task).
  const [serverTaskId, setServerTaskId] = useState<string | null | undefined>(undefined);
  const [runStateError, setRunStateError] = useState<string | null>(null);
  // A run under way in any project, from the daemon's list of runs (the selected project's when it
  // has one): it keeps the refresh going, while the cockpit below keeps to the selected project's run.
  const [serverRun, setServerRun] = useState<ServerRunStatus | null>(null);
  // Every run under way, in the daemon's order: one chip each, and a notice for each halted run
  // of a project that is not selected.
  const [runsUnderWay, setRunsUnderWay] = useState<ServerRunSnapshot['runsUnderWay']>([]);
  // Whether the daemon would refuse a start of the selected project now, and why.
  const [startAvailability, setStartAvailability] = useState<StartAvailability | null>(null);
  // The project whose halt the halt dialog shows: its resolution goes to that project's run.
  const haltProjectRef = React.useRef<string | null>(null);

  /** Applies a server snapshot: run state, active task, phase and halt all come from the daemon. */
  const applySnapshot = React.useCallback(
    ({ run, halt, underWay, runsUnderWay: active }: ServerRunSnapshot) => {
      setServerRun(underWay?.run ?? run);
      setRunsUnderWay(active);
      // A run for another project is not this cockpit's run.
      const ours = run.projectId === null || run.projectId === activeProjectIdRef.current;
      const state = ours ? toQueueState(run.state) : 'idle';
      const index =
        ours && run.taskId ? stagedTasks.findIndex((task) => task.id === run.taskId) : -1;
      queueControlManager.syncFromServer(
        state,
        Math.max(index, 0),
        index >= 0 ? stagedTasks[index] : null,
      );
      setServerTaskId(ours ? run.taskId : null);
      shownRunIdRef.current = ours ? run.runId : null;
      // Every snapshot sets the phase, so nothing from an earlier run survives: QA only for a
      // completed run, the server's phase while it has one, and the pending start otherwise.
      const phase = ours ? toCockpitPhase(run.phase) : null;
      setCurrentPhase(ours && run.state === 'completed' ? 'qa' : (phase ?? 'refine'));
      if (!ours) return;
      const progress = `${run.runId ?? ''}|${run.state}|${run.completedTasks}|${run.taskId ?? ''}`;
      if (runProgressRef.current !== null && runProgressRef.current !== progress) {
        setQueueReloadToken((token) => token + 1);
      }
      runProgressRef.current = progress;
      if (run.state === 'halted' && halt) {
        setHaltReason(halt.message);
        const key = `${halt.timestamp ?? ''}|${halt.reason}|${halt.taskId ?? ''}`;
        if (shownHaltRef.current !== key) {
          shownHaltRef.current = key;
          haltProjectRef.current = run.projectId ?? activeProjectIdRef.current;
          setHaltModalData({ ...halt });
          setIsHaltModalOpen(true);
        }
      } else if (run.state !== 'halted') {
        setHaltReason(null);
        // The halt is over, however it ended: nothing is left for the dialog to resolve.
        setIsHaltModalOpen(false);
        setHaltResolveError(null);
      }
    },
    [stagedTasks, queueControlManager],
  );

  const refreshRunState = React.useCallback(
    async (signal?: AbortSignal) => {
      if (typeof window === 'undefined' || typeof window.fetch !== 'function') return;
      try {
        const projectId = activeProjectIdRef.current;
        const [snapshot, availability] = await Promise.all([
          fetchRunSnapshot(window.fetch.bind(window), projectId, signal),
          projectId
            ? fetchStartAvailability(projectId, window.fetch.bind(window), signal)
            : Promise.resolve(null),
        ]);
        applySnapshot(snapshot);
        setStartAvailability(availability);
        setRunStateError(null);
      } catch (error) {
        if (!signal?.aborted)
          setRunStateError(error instanceof Error ? error.message : String(error));
      }
    },
    [applySnapshot],
  );

  // Hydrate from the daemon on load and whenever the project or its queue changes.
  React.useEffect(() => {
    const controller = new AbortController();
    void refreshRunState(controller.signal);
    return () => controller.abort();
  }, [refreshRunState, activeProjectId]);

  // While the server run is active, keep refreshing it; the phase moves only with the server.
  // A run of another project is followed too, for the run chip.
  // Any run still moving keeps the refresh going, so every chip stays current.
  const serverRunning =
    serverRun?.state === 'running' || runsUnderWay.some((entry) => entry.run.state === 'running');
  // A halt is followed too: it can end from another tab or the run details page.
  React.useEffect(() => {
    if (queueState !== 'running' && queueState !== 'halted' && !serverRunning) return;
    const controller = new AbortController();
    const timer = setInterval(() => void refreshRunState(controller.signal), RUN_POLL_INTERVAL_MS);
    return () => {
      clearInterval(timer);
      controller.abort();
    };
  }, [queueState, serverRunning, refreshRunState]);

  /**
   * Posts pause or resume to a project's run (the selected project's unless another is named), then
   * shows the run as the daemon reports it.
   */
  const sendRunControl = async (
    action: 'pause' | 'resume',
    projectId: string | null = activeProjectIdRef.current,
  ): Promise<boolean> => {
    if (typeof window === 'undefined' || typeof window.fetch !== 'function') return false;
    if (!projectId) {
      setRunStateError(`Select a repository before you ${action} its run.`);
      return false;
    }
    try {
      const response = await window.fetch(projectRunPath(projectId, action), { method: 'POST' });
      if (!response.ok) {
        const body = (await response.json().catch(() => ({}))) as { error?: { message?: string } };
        // A refused control means the cockpit was out of date: catch up with the daemon first,
        // then show why (a successful refresh clears the alert).
        await refreshRunState();
        setRunStateError(body.error?.message ?? `${action} failed (${response.status})`);
        return false;
      }
      setRunStateError(null);
    } catch (error) {
      setRunStateError(error instanceof Error ? error.message : String(error));
      return false;
    }
    await refreshRunState();
    return true;
  };

  // Live output: the active task's harness stdout and stderr arrive over the terminal socket.
  const socket = useTerminalSocket({
    WebSocketClass: WebSocketClass ?? undefined,
    autoConnect: WebSocketClass !== null,
  });
  const serverTaskIdRef = React.useRef<string | null | undefined>(undefined);
  serverTaskIdRef.current = serverTaskId;
  // The run the cockpit shows: the selected project's. Two projects can hold the same task ID, so
  // output is matched by project and run as well as by task.
  const shownRunIdRef = React.useRef<string | null>(null);
  const refreshRef = React.useRef(refreshRunState);
  refreshRef.current = refreshRunState;
  React.useEffect(
    () =>
      socket.manager.onFrame((frame) => {
        if (frame.type === 'task:stdout' || frame.type === 'task:stderr') {
          if (!frame.taskId || frame.taskId !== serverTaskIdRef.current) return;
          // A run's output always names its project; output of another project's run, or of an
          // earlier run of this one, is not this cockpit's.
          if (!frame.projectId || frame.projectId !== activeProjectIdRef.current) return;
          if (frame.runId && shownRunIdRef.current && frame.runId !== shownRunIdRef.current) return;
          const chunk = frame.chunk ?? (frame.data as { chunk?: string } | undefined)?.chunk ?? '';
          setTerminalFrames((prev) =>
            boundFrames([
              ...prev,
              {
                type: frame.type === 'task:stdout' ? 'stdout' : 'stderr',
                chunk,
                taskId: frame.taskId,
                timestamp: frame.timestamp,
              },
            ]),
          );
          return;
        }
        if (RUN_EVENT_FRAMES.has(frame.type)) void refreshRef.current();
      }),
    [socket.manager],
  );
  // Every (re)connect catches up on what happened while the socket was down.
  React.useEffect(() => {
    if (socket.status === 'connected') void refreshRef.current();
  }, [socket.status]);
  // No server-side task filter: it would also hide the next task's stage_start, which is what
  // tells the cockpit the run moved on. The frame handler above filters output by task instead.
  const terminalStatus = socket.status === 'connected' ? 'connected' : 'disconnected';

  const startServerRun = async () => {
    const projectId = activeProjectIdRef.current;
    if (!projectId || typeof window === 'undefined' || typeof window.fetch !== 'function') {
      setQueueError('Select a repository before starting the queue.');
      return;
    }
    const outcome = await requestServerStart(projectId, window.fetch.bind(window));
    if (!outcome.ok) {
      setQueueError(outcome.message);
      setRefusedSkills({ message: outcome.message, keys: outcome.skills ?? [] });
      return;
    }
    setQueueError(null);
    await refreshRunState();
  };

  const isExecuting = queueState === 'running';
  /** A project by name, or its ID when the registry does not know it. */
  const projectNameOf = (projectId: string) =>
    registeredProjects.find((project) => project.id === projectId)?.name ?? projectId;
  // The runs under way, from the daemon, whichever project is selected.
  const chips = runsUnderWay.flatMap(({ run, halt }) =>
    run.projectId && (run.state === 'running' || run.state === 'paused' || run.state === 'halted')
      ? [{ ...run, projectId: run.projectId, state: run.state, halt }]
      : [],
  );
  /** Opens a running project's cockpit, selecting that project first when another is shown. */
  const openRunningCockpit = async (projectId: string) => {
    if (projectId !== activeProjectIdRef.current) await activateProject(projectId);
    if (activeProjectIdRef.current !== projectId) return;
    setRunDetailsTask(null);
    leavingSkills(() => setActiveTab('cockpit'));
  };
  // Start stays disabled with the daemon's own sentence while it would refuse a start.
  const startBlockedReason =
    startAvailability && !startAvailability.canStart ? startAvailability.reason : null;
  // While a run is active, only the task the server names is shown; before its first dispatch
  // (or before the queue loads) the header stays on standby instead of guessing the first row.
  const activeExecutingTask =
    queueState === 'idle' || serverTaskId === undefined
      ? stagedTasks[activeTaskIndex] || null
      : serverTaskId
        ? (stagedTasks.find((task) => task.id === serverTaskId) ?? null)
        : null;
  const activeOrSelectedTask = selectedTask || activeExecutingTask;
  const reviewRoundLimit = reviewRoundLimitFor(
    activeOrSelectedTask?.id,
    stagedTasks,
    pipelinePresets,
  );

  const activateProject = async (projectId: string): Promise<void> => {
    if (!projectId || projectId === activeProjectId) return;
    // A run goes on in its own project while another is selected; the run chip keeps it in view.
    setProjectBusy(true);
    setProjectError(null);
    try {
      const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/activate`, {
        method: 'POST',
      });
      if (!response.ok) throw new Error(await responseError(response));
      setRegisteredProjects((current) =>
        current.map((project) => ({ ...project, isActive: project.id === projectId })),
      );
      selectActiveProject(projectId);
      setStagedTasks([]);
      setSelectedTask(null);
      setActiveTaskIndex(0);
      setIsDrawerOpen(false);
      // The open page belongs to a task of the project being left.
      setRunDetailsTask(null);
    } catch (error) {
      setProjectError(error instanceof Error ? error.message : String(error));
      setRunDetailsTask(null);
      leavingSkills(() => setActiveTab('settings'));
    } finally {
      setProjectBusy(false);
    }
  };

  // Allowed during a queue run: each phase reads the list when it starts.
  const setReferenceRepositories = async (projectId: string, paths: string[]): Promise<boolean> => {
    setProjectBusy(true);
    setProjectError(null);
    try {
      const response = await fetch(
        `/api/projects/${encodeURIComponent(projectId)}/reference-repositories`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ paths }),
        },
      );
      if (!response.ok) throw new Error(await responseError(response));
      const body = (await response.json()) as { data: RegisteredProject };
      setRegisteredProjects((current) =>
        current.map((project) => (project.id === projectId ? body.data : project)),
      );
      return true;
    } catch (error) {
      setProjectError(error instanceof Error ? error.message : String(error));
      return false;
    } finally {
      setProjectBusy(false);
    }
  };

  // Allowed during a queue run: finalize reads the limits at each commit and push.
  const setGitTimeouts = async (projectId: string, timeouts: GitTimeouts): Promise<boolean> => {
    setProjectBusy(true);
    setProjectError(null);
    try {
      const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/git-timeouts`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(timeouts),
      });
      if (!response.ok) throw new Error(await responseError(response));
      const body = (await response.json()) as { data: RegisteredProject };
      setRegisteredProjects((current) =>
        current.map((project) => (project.id === projectId ? body.data : project)),
      );
      return true;
    } catch (error) {
      setProjectError(error instanceof Error ? error.message : String(error));
      return false;
    } finally {
      setProjectBusy(false);
    }
  };

  const addProject = async (repositoryPath: string, name?: string): Promise<boolean> => {
    if (queueState === 'running' || queueState === 'paused') {
      setProjectError('Stop the current queue before adding and selecting a repository.');
      return false;
    }
    setProjectBusy(true);
    setProjectError(null);
    try {
      const response = await fetch('/api/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: repositoryPath, name }),
      });
      if (!response.ok) throw new Error(await responseError(response));
      const body = (await response.json()) as { data: RegisteredProject };
      setRegisteredProjects((current) => [body.data, ...current]);
      if (body.data.isActive) {
        selectActiveProject(body.data.id);
      } else {
        const activation = await fetch(
          `/api/projects/${encodeURIComponent(body.data.id)}/activate`,
          {
            method: 'POST',
          },
        );
        if (!activation.ok) throw new Error(await responseError(activation));
        setRegisteredProjects((current) =>
          current.map((project) => ({ ...project, isActive: project.id === body.data.id })),
        );
        selectActiveProject(body.data.id);
        setStagedTasks([]);
        setSelectedTask(null);
      }
      return true;
    } catch (error) {
      setProjectError(error instanceof Error ? error.message : String(error));
      return false;
    } finally {
      setProjectBusy(false);
    }
  };

  const handleStageTasks = async (newTasks: CatalogDrawerTask[]) => {
    const projectId = activeProjectId;
    if (!projectId) return;
    await runProjectScoped(
      projectId,
      () => activeProjectIdRef.current,
      async () => {
        const response = await fetch('/api/queue/stage', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ projectId, tasks: newTasks }),
        });
        if (!response.ok) throw new Error(await responseError(response));
        const body = (await response.json()) as { data: { items: QueuedTaskItem[] } };
        return body.data.items;
      },
      (items) => {
        setStagedTasks(items);
        setQueueError(null);
      },
      (error) => setQueueError(error instanceof Error ? error.message : String(error)),
    );
  };

  const handleReorderQueue = async (reordered: QueuedTaskItem[]) => {
    if (reordered.length < stagedTasks.length) return;
    const projectId = activeProjectId;
    const previous = stagedTasks;
    setStagedTasks(reordered);
    await runProjectScoped(
      projectId,
      () => activeProjectIdRef.current,
      async () => {
        const response = await fetch('/api/queue/reorder', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            projectId,
            queueIds: reordered.map((task) => task.queueId),
          }),
        });
        if (!response.ok) throw new Error(await responseError(response));
      },
      () => setQueueError(null),
      (error) => {
        setStagedTasks(previous);
        setQueueError(error instanceof Error ? error.message : String(error));
      },
    );
  };

  const handlePipelineChange = async (taskId: string, pipelineId: string) => {
    const task = stagedTasks.find((item) => item.id === taskId);
    if (!task?.queueId) return;
    const queueId = task.queueId;
    const projectId = activeProjectId;
    const previous = stagedTasks;
    // The server drops a reassigned task's pipeline copy; mirror that so its limit follows.
    setStagedTasks((prev) =>
      prev.map((item) =>
        item.id === taskId
          ? { ...item, assignedPipeline: pipelineId, pipelineSnapshot: undefined }
          : item,
      ),
    );
    await runProjectScoped(
      projectId,
      () => activeProjectIdRef.current,
      async () => {
        const response = await fetch(`/api/queue/${encodeURIComponent(queueId)}/pipeline`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ projectId, pipelineId }),
        });
        if (!response.ok) throw new Error(await responseError(response));
      },
      () => setQueueError(null),
      (error) => {
        setStagedTasks(previous);
        setQueueError(error instanceof Error ? error.message : String(error));
      },
    );
  };

  const handleRemoveQueueTask = async (taskId: string) => {
    const task = stagedTasks.find((item) => item.id === taskId);
    if (!task?.queueId) return;
    const queueId = task.queueId;
    const projectId = activeProjectId;
    await runProjectScoped(
      projectId,
      () => activeProjectIdRef.current,
      async () => {
        const response = await fetch(
          `/api/queue/${encodeURIComponent(queueId)}?projectId=${encodeURIComponent(projectId)}`,
          { method: 'DELETE' },
        );
        if (!response.ok) throw new Error(await responseError(response));
        const body = (await response.json()) as { data: { items: QueuedTaskItem[] } };
        return body.data.items;
      },
      (items) => {
        setStagedTasks(items);
        setQueueError(null);
      },
      (error) => setQueueError(error instanceof Error ? error.message : String(error)),
    );
  };

  const handlePause = () => sendRunControl('pause');

  const handleResume = () => sendRunControl('resume');

  // Emergency Halt aborts the daemon's run; the cockpit shows whatever state the daemon reports.
  /** Aborts a project's run: the selected project's unless another is named (the run chip's). */
  const handleHalt = async (
    reason?: string,
    projectId: string | null = activeProjectIdRef.current,
  ) => {
    const haltMsg = reason || 'Emergency halt executed by user';
    const outcome =
      typeof window !== 'undefined' && typeof window.fetch === 'function' && projectId
        ? await submitHaltResolution(
            projectId,
            { action: 'abort', note: haltMsg },
            window.fetch.bind(window),
          )
        : { ok: false as const, message: 'The daemon is unreachable from this page.' };
    if (!outcome.ok) {
      setRunStateError(outcome.message);
      return false;
    }
    setTerminalFrames((prev) =>
      boundFrames([
        ...prev,
        { type: 'system', data: `[HALT] ${haltMsg}`, timestamp: new Date().toISOString() },
      ]),
    );
    await refreshRunState();
    return true;
  };

  /**
   * Posts a resolution of the current halt to its project's run and, when the daemon applied it,
   * follows the run.
   */
  const resolveHalt = async (
    action: HaltResolutionAction,
    note?: string,
    answers?: string[],
    reply?: string,
    projectId: string | null = haltProjectRef.current ?? activeProjectIdRef.current,
  ): Promise<HaltResolutionOutcome> => {
    const activeTaskId = haltModalData?.taskId || stagedTasks[activeTaskIndex]?.id;

    // The server run is the authority: a refused resolution leaves the halt as it is.
    const outcome =
      typeof window !== 'undefined' && typeof window.fetch === 'function' && projectId
        ? await submitHaltResolution(
            projectId,
            { action, taskId: haltModalData?.taskId, note, answers, reply },
            window.fetch.bind(window),
          )
        : { ok: false as const, message: 'The daemon is unreachable from this page.' };
    if (!outcome.ok) return outcome;

    // Applied on the server; the next snapshot shows what the run does with it.
    setIsResolvingHalt(false);
    setIsHaltModalOpen(false);
    const done =
      action === 'clarify'
        ? 'Clarification recorded'
        : action === 'reply'
          ? 'Reply sent'
          : action === 'add_budget'
            ? 'Budget limit raised'
            : action === 'extra_round'
              ? 'One more round granted'
              : 'Retry requested';
    const frameText =
      action === 'abort'
        ? '[RESOLVE] Queue execution aborted by operator.'
        : action === 'skip'
          ? `[RESOLVE] Task ${displayTaskId(activeTaskId || 'active')} skipped.`
          : `[RESOLVE] ${done} for task ${displayTaskId(activeTaskId || 'active')}.`;
    setTerminalFrames((prev) => [
      ...prev,
      { type: 'system', data: frameText, timestamp: new Date().toISOString() },
    ]);
    await refreshRunState();
    return outcome;
  };

  const handleResolveHalt = async (
    action: HaltResolutionAction,
    note?: string,
    answers?: string[],
    reply?: string,
  ) => {
    setIsResolvingHalt(true);
    setHaltResolveError(null);
    const outcome = await resolveHalt(action, note, answers, reply);
    if (!outcome.ok) {
      // A refused resolution keeps the halt open with its reason, unless the halt has ended.
      setHaltResolveError(outcome.message);
      setIsResolvingHalt(false);
      await refreshRunState();
      return false;
    }
    return true;
  };

  /** The run details page's reply: the same request as the modal's, with the refusal handed back. */
  const handleReplyFromRunDetails = async (text: string) => {
    // The run details page shows a task of the selected project.
    const outcome = await resolveHalt(
      'reply',
      undefined,
      undefined,
      text,
      activeProjectIdRef.current,
    );
    return outcome.ok ? { ok: true as const } : { ok: false as const, message: outcome.message };
  };

  // A daemon halt is cleared only by a resolution, so Reset reopens it instead of faking idle.
  const handleResetHalt = () => {
    void (async () => {
      await refreshRunState();
      if (queueControlManager.getState() === 'halted') setIsHaltModalOpen(true);
    })();
  };

  return (
    <Layout
      title={initialTitle}
      projects={registeredProjects}
      activeProjectId={activeProjectId}
      onProjectChange={(projectId) => void activateProject(projectId)}
      queueCount={queueCount}
      activeTab={activeTab}
      onTabChange={(tab) => {
        const change = () => {
          // Choosing a tab leaves the run details page.
          setRunDetailsTask(null);
          setActiveTab(tab);
        };
        // A changed skill form is not dropped by a click on another tab without a question.
        if (tab === 'skills') change();
        else leavingSkills(change);
      }}
      isExecuting={isExecuting}
    >
      {chips.map((chip) => (
        <RunChip
          key={chip.projectId}
          projectId={chip.projectId}
          state={chip.state}
          projectName={projectNameOf(chip.projectId)}
          isElsewhere={chip.projectId !== activeProjectId}
          taskId={chip.taskId}
          phase={chip.phase}
          haltMessage={chip.state === 'halted' ? (chip.halt?.message ?? null) : null}
          waitingFor={chip.waitingFor ?? null}
          busy={projectBusy}
          onOpen={() => void openRunningCockpit(chip.projectId)}
          onPause={() => void sendRunControl('pause', chip.projectId)}
          onResume={() => void sendRunControl('resume', chip.projectId)}
          onAbort={() => void handleHalt('Aborted from the run chip', chip.projectId)}
        />
      ))}
      {chips
        .filter((chip) => chip.state === 'halted' && chip.projectId !== activeProjectId)
        .map((chip) => (
          <div
            key={`halt-${chip.projectId}`}
            className="halt-notice"
            role="alert"
            data-testid="halt-notice"
            data-project-id={chip.projectId}
          >
            <span>
              {projectNameOf(chip.projectId)} halted:{' '}
              {chip.halt?.message ?? chip.message ?? 'Waiting for a resolution'}
            </span>
            <button
              type="button"
              className="baymax-btn baymax-btn--sm"
              data-testid="halt-notice-open"
              disabled={projectBusy}
              onClick={() => {
                // The dialog opens for this halt even when the owner closed it before.
                shownHaltRef.current = null;
                void openRunningCockpit(chip.projectId);
              }}
            >
              Open
            </button>
          </div>
        ))}
      {runDetailsTask && (
        <RunDetailsView
          projectId={activeProjectId}
          task={runDetailsTask}
          taskIsRunning={isExecuting && serverTaskId === runDetailsTask.id}
          socket={socket.manager}
          halt={currentHalt}
          onReply={handleReplyFromRunDetails}
          openOutputOf={runDetailsTask.outputOf ?? null}
          onBack={() => setRunDetailsTask(null)}
        />
      )}
      {!runDetailsTask && activeTab === 'cockpit' && (
        <section
          className="baymax-view baymax-view--cockpit"
          id="view-cockpit"
          role="tabpanel"
          aria-labelledby="tab-cockpit"
          data-testid="view-cockpit"
        >
          <CockpitHeader
            activeTask={activeExecutingTask}
            pipelinePresetName={
              pipelineOptions.find(
                (pipeline) => pipeline.id === activeExecutingTask?.assignedPipeline,
              )?.name
            }
            currentPhase={currentPhase}
            reworkRound={reworkRound}
            isExecuting={isExecuting || queueState === 'paused'}
            isPaused={queueState === 'paused'}
            onSwitchToQueue={() => setActiveTab('queue')}
            onOpenRunDetails={
              activeExecutingTask
                ? () =>
                    setRunDetailsTask({
                      id: activeExecutingTask.id,
                      title: activeExecutingTask.title,
                    })
                : undefined
            }
          />

          {runStateError && (
            <p role="alert" data-testid="cockpit-run-state-error">
              Run state may be stale: {runStateError}
            </p>
          )}

          <EmergencyControls
            isExecuting={isExecuting || queueState === 'paused'}
            isPaused={queueState === 'paused'}
            isHalted={queueState === 'halted'}
            haltReason={haltReason}
            activeTaskId={activeExecutingTask?.id}
            activeTaskTitle={activeExecutingTask?.title}
            onPause={handlePause}
            onResume={handleResume}
            onHalt={handleHalt}
            onResetHalt={handleResetHalt}
            onOpenHaltModal={() => setIsHaltModalOpen(true)}
          />

          <HaltModal
            isOpen={isHaltModalOpen}
            haltData={haltModalData}
            isResolving={isResolvingHalt}
            resolveError={haltResolveError}
            onResolve={handleResolveHalt}
            reply={replyCheck}
            onOpenRunDetails={
              currentHalt?.taskId
                ? () => {
                    const taskId = currentHalt.taskId!;
                    setRunDetailsTask({
                      id: taskId,
                      title: stagedTasks.find((task) => task.id === taskId)?.title,
                      // The turn a reply would continue, or the run the halt followed.
                      outputOf: replyCheck?.available
                        ? replyCheck.executionId
                        : currentHalt.executionId,
                    });
                    setIsHaltModalOpen(false);
                    setHaltResolveError(null);
                  }
                : undefined
            }
            onClose={() => {
              setIsHaltModalOpen(false);
              setHaltResolveError(null);
            }}
          />

          <TerminalConsole
            frames={terminalFrames}
            status={terminalStatus}
            activeTaskId={activeExecutingTask?.id}
            onClear={() => setTerminalFrames([])}
          />

          <TaskIframeViewer
            task={activeOrSelectedTask}
            projectId={activeProjectId}
            reloadKey={`${activeProjectId}-${currentPhase}-${reworkRound}-${activeOrSelectedTask?.id || ''}-${activeOrSelectedTask?.status || ''}`}
            initialExpanded={initialTaskViewerExpanded}
            onOpenReviewHistory={() => setIsReviewHistoryOpen(true)}
            onClose={selectedTask ? () => setSelectedTask(null) : undefined}
          />

          <div className="baymax-hero">
            <h2>Operational Execution Cockpit</h2>
            <p>
              Local-first orchestrator running on your workstation with zero cloud dependencies.
              Managing multi-harness agent pipelines, real-time terminal streaming, and
              deterministic task catalog drains.
            </p>
          </div>

          {!activeProjectId && (
            <div className="cockpit-card" role="status">
              <h3>No repository selected</h3>
              <p>Add a repository in Settings to browse its task catalog.</p>
              <button type="button" className="baymax-btn" onClick={() => setActiveTab('settings')}>
                Open Settings
              </button>
            </div>
          )}

          <div className="cockpit-grid">
            <div className="cockpit-card" data-testid="cockpit-card-queue">
              <h3>Visual Execution Queue</h3>
              <p>
                Stage, prioritize, and monitor serial drain tasks across discovered Window Tide
                catalogs.
              </p>
              <div className="cockpit-card-actions">
                <span className="status-pill status-pill--ready">Ready</span>
                <button
                  type="button"
                  className="baymax-btn baymax-btn--sm"
                  data-testid="stage-demo-task-btn"
                  onClick={openCatalogDrawer}
                >
                  + Stage Task
                </button>
              </div>
            </div>

            <div className="cockpit-card" data-testid="cockpit-card-terminal">
              <h3>Live Terminal Stream</h3>
              <p>
                Multiplexed WebSocket telemetry broadcasting CLI subprocess stdout/stderr directly
                to browser.
              </p>
              <span className="status-pill status-pill--ready">Listening</span>
            </div>

            <div className="cockpit-card" data-testid="cockpit-card-harnesses">
              <h3>Agent Harnesses</h3>
              <p>
                Local adapter supervision for Claude Code, Antigravity, OpenAI Codex, and OpenCode
                CLIs.
              </p>
              <div className="cockpit-card-actions">
                <span className="status-pill status-pill--ready">Supervised</span>
                <button
                  type="button"
                  className="baymax-btn baymax-btn--sm"
                  data-testid="open-harness-registry-btn"
                  onClick={() => setActiveTab('settings')}
                >
                  Manage Registry
                </button>
              </div>
            </div>
          </div>
        </section>
      )}

      {!runDetailsTask && activeTab === 'queue' && (
        <section
          className="baymax-view baymax-view--queue"
          id="view-queue"
          role="tabpanel"
          aria-labelledby="tab-queue"
          data-testid="view-queue"
        >
          <div className="baymax-hero">
            <h2>Visual Execution Queue &amp; Staging</h2>
            <p>
              Inspect discovered Window Tide tasks, configure execution priority, and manage serial
              queue state machines for active workspace <strong>{activeProjectId}</strong>.
            </p>
          </div>

          <div className="cockpit-card" data-testid="queue-management-card">
            <h3>Staged Execution Queue</h3>
            <p>
              Currently <strong>{queueCount}</strong> task{queueCount === 1 ? '' : 's'} staged for
              sequential execution.
            </p>
            <QueueControls
              items={stagedTasks}
              manager={queueControlManager}
              activeTaskId={activeExecutingTask?.id}
              onStageTasks={openCatalogDrawer}
              startBlockedReason={startBlockedReason}
            />
          </div>

          <QueueTable
            items={stagedTasks}
            pipelines={pipelineOptions}
            loading={queueBusy}
            onReorder={handleReorderQueue}
            onPipelineChange={handlePipelineChange}
            onRemoveTask={handleRemoveQueueTask}
            onOpenCatalogDrawer={openCatalogDrawer}
            onOpenRunDetails={(task) => setRunDetailsTask({ id: task.id, title: task.title })}
            projectId={activeProjectId}
          />
          {catalogError && <p role="alert">Catalog: {catalogError}</p>}
          {queueError && (
            <p role="alert" data-testid="queue-error">
              Queue: {queueError}
              {refusedSkills?.message === queueError &&
                refusedSkills.keys.map((key) => (
                  <React.Fragment key={key}>
                    {' '}
                    <button
                      type="button"
                      data-testid={`queue-error-skill-${key}`}
                      onClick={() => {
                        setSkillToOpen((current) => ({ key, id: (current?.id ?? 0) + 1 }));
                        setRunDetailsTask(null);
                        setActiveTab('skills');
                      }}
                    >
                      Open {key} in Skills
                    </button>
                  </React.Fragment>
                ))}
            </p>
          )}
          {runStateError && <p role="alert">Run state: {runStateError}</p>}
        </section>
      )}

      {!runDetailsTask && activeTab === 'pipelines' && (
        <section
          className="baymax-view baymax-view--pipelines"
          id="view-pipelines"
          role="tabpanel"
          aria-labelledby="tab-pipelines"
          data-testid="view-pipelines"
        >
          <div className="baymax-hero">
            <h2>Agent Pipeline Engine</h2>
            <p>Pipeline presets and their stage runners. Pipelines are shared by every project.</p>
          </div>

          <PipelineListView
            queueRunning={queueState === 'running' || queueState === 'paused'}
            onChanged={() => {
              setPipelinesReloadToken((token) => token + 1);
              // Archiving may have removed waiting tasks from the queue.
              setQueueReloadToken((token) => token + 1);
            }}
          />
        </section>
      )}

      {!runDetailsTask && activeTab === 'skills' && (
        <section
          className="baymax-view baymax-view--skills"
          id="view-skills"
          role="tabpanel"
          aria-labelledby="tab-skills"
          data-testid="view-skills"
        >
          <div className="baymax-hero">
            <h2>Skills</h2>
            <p>
              The skill behind each pipeline stage, with its versions. Skills are shared by every
              project.
            </p>
          </div>

          <SkillListView
            leaveGuard={skillsLeaveGuard}
            openRequest={skillToOpen}
            onOpenRequestTaken={() => setSkillToOpen(null)}
          />
        </section>
      )}

      {!runDetailsTask && activeTab === 'costs' && (
        <>
          <CostBreakdownView
            projectId={activeProjectId}
            initialData={initialCostData}
            initialMode={initialCostViewMode}
          />
          <ModelPricesView />
        </>
      )}

      {!runDetailsTask && activeTab === 'settings' && (
        <section
          className="baymax-view baymax-view--settings"
          id="view-settings"
          role="tabpanel"
          aria-labelledby="tab-settings"
          data-testid="view-settings"
        >
          <div className="baymax-hero">
            <h2>Cockpit Settings &amp; Harness Configuration</h2>
            <p>Workstation environment parameters, CLI binary overrides, and UI preferences.</p>
          </div>

          <div className="cockpit-card" data-testid="settings-card">
            <h3>Active Project Context</h3>
            <p>
              Current Workspace ID: <code>{activeProjectId || 'None selected'}</code>
            </p>
            <span
              className={`status-pill ${activeProjectId ? 'status-pill--ready' : 'status-pill--idle'}`}
            >
              {activeProjectId ? 'Configured' : 'Add a repository'}
            </span>
          </div>

          {/* A changed limit can change whether Start may run: ask the daemon again at once. */}
          <RunningProjectsSettings onSaved={() => void refreshRunState()} />

          <ProjectRegistryView
            projects={registeredProjects}
            activeProjectId={activeProjectId}
            busy={projectBusy}
            error={projectError}
            onAdd={addProject}
            onActivate={activateProject}
            onSetReferenceRepositories={setReferenceRepositories}
            onSetGitTimeouts={setGitTimeouts}
          />

          <HarnessRegistryView
            initialCliHarnesses={initialCliHarnesses}
            initialHomelabServers={initialHomelabServers}
          />
        </section>
      )}

      <CatalogStagingDrawer
        isOpen={isDrawerOpen}
        onClose={() => setIsDrawerOpen(false)}
        projectId={activeProjectId}
        milestones={catalogMilestones}
        loading={catalogLoading}
        error={catalogError}
        issues={catalogIssues}
        stagedTaskIds={stagedTasks.map((t) => t.id)}
        onStageTasks={(tasks) => void handleStageTasks(tasks)}
      />

      <ReviewHistoryDrawer
        isOpen={isReviewHistoryOpen}
        onClose={() => setIsReviewHistoryOpen(false)}
        task={activeOrSelectedTask}
        // Only a history given by the caller is shown as it is; otherwise the drawer fetches it.
        history={initialReviewHistory ?? undefined}
        projectId={activeProjectId}
        maxReviewRounds={reviewRoundLimit}
      />
    </Layout>
  );
}

export default App;
