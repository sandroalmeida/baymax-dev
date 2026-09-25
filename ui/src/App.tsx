import React, { useState } from 'react';
import { Layout } from './components/Layout.js';
import { NavigationTab, ProjectOption, DEFAULT_PROJECTS } from './components/Header.js';
import { CatalogStagingDrawer, CatalogDrawerTask } from './components/CatalogStagingDrawer.js';
import { QueueTable, QueuedTaskItem } from './components/QueueTable.js';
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
import {
  HarnessRegistryView,
  HarnessProbeResult,
  HomeLabServerHealth,
} from './components/HarnessRegistryView.js';
import type { TerminalFrame } from './types/websocket.js';

export interface AppProps {
  initialTitle?: string;
  initialTab?: NavigationTab;
  initialProject?: string;
  projects?: ProjectOption[];
  initialQueueCount?: number;
  initialExecuting?: boolean;
  initialPaused?: boolean;
  initialHalted?: boolean;
  initialHaltReason?: string;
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
}

export function App({
  initialTitle = 'Baymax',
  initialTab = 'cockpit',
  initialProject = 'baymax-dev',
  projects = DEFAULT_PROJECTS,
  initialQueueCount = 0,
  initialExecuting = false,
  initialPaused = false,
  initialHalted = false,
  initialHaltReason,
  initialHaltModalOpen = false,
  initialHaltData,
  initialPhase = 'refine',
  initialReworkRound = 0,
  initialTerminalFrames,
  initialSelectedTask = null,
  initialTaskViewerExpanded = false,
  initialReviewHistoryOpen = false,
  initialReviewHistory = null,
  initialCliHarnesses,
  initialHomelabServers,
}: AppProps): React.JSX.Element {
  const [activeTab, setActiveTab] = useState<NavigationTab>(initialTab);
  const [activeProjectId, setActiveProjectId] = useState<string>(initialProject);
  const [isDrawerOpen, setIsDrawerOpen] = useState<boolean>(false);
  const [stagedTasks, setStagedTasks] = useState<QueuedTaskItem[]>(() => {
    if (initialQueueCount > 0) {
      return Array.from({ length: initialQueueCount }, (_, i) => ({
        id: `M4.2·${i + 1}`,
        title: `Staged Task ${i + 1}`,
        status: 'Ready',
        type: 'feature',
        href: `m4/m4.2-visual-execution-queue-staging-manager/feature-task-${i + 1}.html`,
        milestoneId: 'm4.2',
        milestoneTitle: 'M4.2 — Visual execution queue & staging manager',
      }));
    }
    return [];
  });
  const queueCount = stagedTasks.length;

  const [queueState, setQueueState] = useState<QueueExecutionState>(
    initialHalted ? 'halted' : initialPaused ? 'paused' : initialExecuting ? 'running' : 'idle',
  );
  const [haltReason, setHaltReason] = useState<string | null>(
    initialHaltReason || (initialHalted ? 'Initial halt state' : null),
  );
  const [isHaltModalOpen, setIsHaltModalOpen] = useState<boolean>(() =>
    Boolean(initialHaltModalOpen || (initialHalted && initialHaltReason)),
  );
  const [haltModalData, setHaltModalData] = useState<HaltModalData | null>(() => {
    if (initialHaltData) return initialHaltData;
    if (initialHalted) {
      return {
        taskId: initialQueueCount > 0 ? 'M4.2·1' : 'M4.3·4',
        reason: 'MANUAL_HALT',
        message: initialHaltReason || 'Execution was halted by supervisor.',
        timestamp: new Date().toISOString(),
      };
    }
    return null;
  });
  const [isResolvingHalt, setIsResolvingHalt] = useState<boolean>(false);
  const [selectedTask, setSelectedTask] = useState<
    TaskIframeViewerTarget | CatalogDrawerTask | QueuedTaskItem | null
  >(initialSelectedTask);
  const [isReviewHistoryOpen, setIsReviewHistoryOpen] = useState<boolean>(initialReviewHistoryOpen);
  const [activeTaskIndex, setActiveTaskIndex] = useState<number>(0);
  const [currentPhase, setCurrentPhase] = useState<CockpitLifecyclePhase>(initialPhase);
  const [reworkRound, setReworkRound] = useState<number>(initialReworkRound);
  const [terminalFrames, setTerminalFrames] = useState<TerminalFrame[]>(() => {
    if (initialTerminalFrames) {
      return initialTerminalFrames;
    }
    if (initialExecuting) {
      return [
        {
          type: 'system',
          data: 'Baymax daemon supervisor initialized. WebSocket multiplexer listening.',
          timestamp: new Date().toISOString(),
        },
        {
          type: 'stdout',
          chunk: '\x1b[36m[baymax]\x1b[0m Dispatching task execution stream...\r\n',
          timestamp: new Date().toISOString(),
        },
      ];
    }
    return [];
  });

  const queueControlManager = React.useMemo(
    () =>
      new QueueControlManager({
        state: initialHalted
          ? 'halted'
          : initialPaused
            ? 'paused'
            : initialExecuting
              ? 'running'
              : 'idle',
        totalTasks: stagedTasks.length,
        currentTaskIndex: 0,
        activeTask: stagedTasks[0] || null,
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  // Sync manager with updated task list and callbacks
  React.useEffect(() => {
    queueControlManager.updateOptions({
      totalTasks: stagedTasks.length,
      activeTask: stagedTasks[activeTaskIndex] || null,
      onStart: () => {
        setQueueState('running');
      },
      onPause: () => {
        setQueueState('paused');
      },
      onResume: () => {
        setQueueState('running');
      },
      onClear: () => {
        setQueueState('idle');
        setActiveTaskIndex(0);
        setStagedTasks([]);
        setCurrentPhase('refine');
        setReworkRound(0);
        setTerminalFrames([]);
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
  }, [stagedTasks, activeTaskIndex, queueControlManager]);

  // Subscribe to queue control manager changes
  React.useEffect(() => {
    const unsub = queueControlManager.onChange(() => {
      setQueueState(queueControlManager.getState());
      setActiveTaskIndex(queueControlManager.getCurrentIndex());
    });
    return unsub;
  }, [queueControlManager]);

  // Progression simulation: when running, step through tasks & lifecycle phases
  React.useEffect(() => {
    if (queueState !== 'running' || stagedTasks.length === 0) {
      return;
    }

    const phases: CockpitLifecyclePhase[] = ['refine', 'implement', 'review', 'qa'];
    const timer = setInterval(() => {
      setCurrentPhase((prev) => {
        const nextIdx = phases.indexOf(prev) + 1;
        if (nextIdx < phases.length) {
          return phases[nextIdx];
        }
        const currIdx = queueControlManager.getCurrentIndex();
        if (currIdx + 1 >= stagedTasks.length) {
          queueControlManager.complete();
          return 'qa';
        } else {
          queueControlManager.advanceTask(stagedTasks[currIdx + 1]);
          return 'refine';
        }
      });
    }, 1500);

    return () => clearInterval(timer);
  }, [queueState, stagedTasks, queueControlManager]);

  const isExecuting = queueState === 'running';
  const activeExecutingTask = stagedTasks[activeTaskIndex] || null;
  const activeOrSelectedTask = selectedTask || activeExecutingTask;

  const handleStageTasks = (newTasks: CatalogDrawerTask[]) => {
    setStagedTasks((prev) => {
      const existingIds = new Set(prev.map((t) => t.id));
      const fresh = newTasks.filter((t) => !existingIds.has(t.id));
      return [...prev, ...fresh];
    });
  };

  const handleReorderQueue = (reordered: QueuedTaskItem[]) => {
    setStagedTasks(reordered);
  };

  const handlePipelineChange = (taskId: string, pipelineId: string) => {
    setStagedTasks((prev) =>
      prev.map((t) => (t.id === taskId ? { ...t, assignedPipeline: pipelineId } : t)),
    );
  };

  const handleRemoveQueueTask = (taskId: string) => {
    setStagedTasks((prev) => prev.filter((t) => t.id !== taskId));
  };

  const handlePause = () => {
    setQueueState('paused');
    queueControlManager.pause();
  };

  const handleResume = () => {
    setQueueState('running');
    queueControlManager.resume();
  };

  const handleHalt = async (reason?: string) => {
    const haltMsg = reason || 'Emergency halt executed by user';
    setQueueState('halted');
    setHaltReason(haltMsg);
    setHaltModalData({
      taskId: stagedTasks[activeTaskIndex]?.id,
      reason: 'MANUAL_HALT',
      message: haltMsg,
      timestamp: new Date().toISOString(),
    });
    setIsHaltModalOpen(true);
    queueControlManager.halt(haltMsg);

    setTerminalFrames((prev) => [
      ...prev,
      {
        type: 'error',
        chunk: `\x1b[31;1m[HALT]\x1b[0m ${haltMsg}\r\n`,
        timestamp: new Date().toISOString(),
      },
      {
        type: 'system',
        data: 'Process cancellation signal dispatched (SIGINT -> SIGKILL). Queue frozen.',
        timestamp: new Date().toISOString(),
      },
    ]);

    try {
      if (typeof window !== 'undefined' && typeof window.fetch === 'function') {
        await fetch('/api/queue/resolve', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'abort',
            note: haltMsg,
            force: true,
          }),
        }).catch(() => {});
      }
    } catch {
      // Non-blocking fallback
    }
  };

  const handleResolveHalt = async (action: HaltResolutionAction, note?: string) => {
    setIsResolvingHalt(true);
    const activeTaskId = haltModalData?.taskId || stagedTasks[activeTaskIndex]?.id;

    try {
      if (typeof window !== 'undefined' && typeof window.fetch === 'function') {
        await fetch('/api/queue/resolve', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action,
            taskId: activeTaskId,
            note,
            force: action === 'abort',
          }),
        }).catch(() => {});
      }
    } catch {
      // Non-blocking fallback
    } finally {
      setIsResolvingHalt(false);
      setIsHaltModalOpen(false);
      setHaltReason(null);
      queueControlManager.resetHalt();

      if (action === 'retry') {
        setQueueState('running');
        queueControlManager.resume();
        setTerminalFrames((prev) => [
          ...prev,
          {
            type: 'system',
            data: `[RESOLVE] Retry signal received for task ${activeTaskId || 'active'}. Execution resuming.`,
            timestamp: new Date().toISOString(),
          },
        ]);
      } else if (action === 'skip') {
        const nextIdx = activeTaskIndex + 1;
        if (nextIdx < stagedTasks.length) {
          queueControlManager.advanceTask(stagedTasks[nextIdx]);
          setQueueState('running');
          setCurrentPhase('refine');
        } else {
          queueControlManager.complete();
          setQueueState('completed');
          setCurrentPhase('qa');
        }
        setTerminalFrames((prev) => [
          ...prev,
          {
            type: 'system',
            data: `[RESOLVE] Task ${activeTaskId || 'active'} skipped. Queue advancing.`,
            timestamp: new Date().toISOString(),
          },
        ]);
      } else if (action === 'abort') {
        setQueueState('idle');
        queueControlManager.reset();
        setTerminalFrames((prev) => [
          ...prev,
          {
            type: 'system',
            data: '[RESOLVE] Queue execution aborted and reset by operator.',
            timestamp: new Date().toISOString(),
          },
        ]);
      }
    }
  };

  const handleResetHalt = () => {
    setHaltReason(null);
    setQueueState('idle');
    queueControlManager.resetHalt();
    setIsHaltModalOpen(false);
    setHaltModalData(null);
  };

  return (
    <Layout
      title={initialTitle}
      projects={projects}
      activeProjectId={activeProjectId}
      onProjectChange={setActiveProjectId}
      queueCount={queueCount}
      activeTab={activeTab}
      onTabChange={setActiveTab}
      isExecuting={isExecuting}
    >
      {activeTab === 'cockpit' && (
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
              activeExecutingTask?.assignedPipeline || 'Standard Autonomous Drain'
            }
            currentPhase={currentPhase}
            reworkRound={reworkRound}
            isExecuting={isExecuting || queueState === 'paused'}
            isPaused={queueState === 'paused'}
            onSwitchToQueue={() => setActiveTab('queue')}
          />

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
            onResolve={handleResolveHalt}
            onClose={() => setIsHaltModalOpen(false)}
          />

          <TerminalConsole
            frames={terminalFrames}
            status={isExecuting ? 'connected' : 'disconnected'}
            activeTaskId={activeExecutingTask?.id}
            onClear={() => setTerminalFrames([])}
          />

          <TaskIframeViewer
            task={activeOrSelectedTask}
            reloadKey={`${currentPhase}-${reworkRound}-${activeOrSelectedTask?.id || ''}-${activeOrSelectedTask?.status || ''}`}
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
                  onClick={() => setIsDrawerOpen(true)}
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

      {activeTab === 'queue' && (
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
              onStageTasks={() => setIsDrawerOpen(true)}
            />
          </div>

          <QueueTable
            items={stagedTasks}
            onReorder={handleReorderQueue}
            onPipelineChange={handlePipelineChange}
            onRemoveTask={handleRemoveQueueTask}
            onOpenCatalogDrawer={() => setIsDrawerOpen(true)}
          />
        </section>
      )}

      {activeTab === 'pipelines' && (
        <section
          className="baymax-view baymax-view--pipelines"
          id="view-pipelines"
          role="tabpanel"
          aria-labelledby="tab-pipelines"
          data-testid="view-pipelines"
        >
          <div className="baymax-hero">
            <h2>Agent Pipeline Engine</h2>
            <p>
              Configure autonomous pipeline presets and multi-stage lifecycle runners for project{' '}
              <strong>{activeProjectId}</strong>.
            </p>
          </div>

          <div className="cockpit-grid">
            <div className="cockpit-card" data-testid="pipeline-preset-card">
              <h3>Standard Autonomous Drain</h3>
              <p>
                Refine &rarr; Implement &rarr; Review (Max Effort) &rarr; Rework &rarr; Finalize
              </p>
              <span className="status-pill status-pill--ready">Active Preset</span>
            </div>
          </div>
        </section>
      )}

      {activeTab === 'costs' && (
        <section
          className="baymax-view baymax-view--costs"
          id="view-costs"
          role="tabpanel"
          aria-labelledby="tab-costs"
          data-testid="view-costs"
        >
          <div className="baymax-hero">
            <h2>Cost Attribution Ledger</h2>
            <p>Real-time token analytics, invocation expenditures, and model telemetry.</p>
          </div>

          <div className="cockpit-grid">
            <div className="cockpit-card" data-testid="costs-summary-card">
              <h3>Session Spend</h3>
              <p>USD \$0.00 across 0 agent turns on project {activeProjectId}.</p>
              <span className="status-pill status-pill--ready">Local Tracking</span>
            </div>
          </div>
        </section>
      )}

      {activeTab === 'settings' && (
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
              Current Workspace ID: <code>{activeProjectId}</code>
            </p>
            <span className="status-pill status-pill--ready">Configured</span>
          </div>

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
        stagedTaskIds={stagedTasks.map((t) => t.id)}
        onStageTasks={handleStageTasks}
      />

      <ReviewHistoryDrawer
        isOpen={isReviewHistoryOpen}
        onClose={() => setIsReviewHistoryOpen(false)}
        task={activeOrSelectedTask}
        history={initialReviewHistory}
        projectId={activeProjectId}
      />
    </Layout>
  );
}

export default App;
