import React, { useCallback, useEffect, useRef, useState } from 'react';
import { daemonAnswer, describeReadFailure } from '../daemonAnswer.js';
import { PIPELINE_STAGES, type PipelineStageName } from './PipelineListView.js';
import { readAlignment, SkillStandings, type AgentAlignmentView } from './SkillAlignment.js';
import {
  NewSkillForm,
  savedAt,
  SkillPage,
  type SkillListEntry,
  type SkillsLeaveGuard,
} from './SkillPage.js';

/** One pipeline stage that names a skill. */
export interface SkillUse {
  pipelineId: string;
  pipeline: string;
  phase: PipelineStageName;
  archived: boolean;
}

/** A pipeline as `GET /api/pipelines?includeArchived=true` returns it, as far as its skills go. */
export type UsingPipeline = {
  id: string;
  name: string;
  archivedAt?: string;
} & Partial<Record<PipelineStageName, { skill?: string }>>;

/** Where each skill is used: for each key, the stages that name it, in the order of the pipelines. */
export function skillUsage(pipelines: UsingPipeline[]): Record<string, SkillUse[]> {
  const usage: Record<string, SkillUse[]> = {};
  for (const pipeline of pipelines) {
    for (const phase of PIPELINE_STAGES) {
      const key = pipeline[phase]?.skill;
      if (!key) continue;
      (usage[key] ??= []).push({
        pipelineId: pipeline.id,
        pipeline: pipeline.name,
        phase,
        archived: Boolean(pipeline.archivedAt),
      });
    }
  }
  return usage;
}

export interface SkillListViewProps {
  /**
   * Set while the tab is shown. Whoever is about to take the tab away calls it with what it was
   * going to do: that runs at once, or after the owner agreed to discard a changed form.
   */
  leaveGuard?: React.MutableRefObject<SkillsLeaveGuard | null>;
  /**
   * A skill to open, asked for from outside the tab (a refused start names it). A new `id` asks
   * again for the same key.
   */
  openRequest?: { key: string; id: number } | null;
  /**
   * The request was taken: it is asked for once, so the caller drops it. The tab is mounted anew
   * on each visit, and a request left standing would open the skill again each time.
   */
  onOpenRequestTaken?: () => void;
}

/** The Skills tab: every stored skill with where it is used; one skill, or a new one, opens above. */
export function SkillListView({
  leaveGuard,
  openRequest,
  onOpenRequestTaken,
}: SkillListViewProps): React.JSX.Element {
  const [skills, setSkills] = useState<SkillListEntry[]>([]);
  /** Where the skills are used: undefined until the pipelines are read, null when they cannot be. */
  const [usage, setUsage] = useState<Record<string, SkillUse[]> | null | undefined>(undefined);
  /**
   * How each skill stands in each agent's folder: undefined until it is read, null when it
   * cannot be.
   */
  const [alignment, setAlignment] = useState<AgentAlignmentView[] | null | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  /** What is open above the list: a skill by its key, the form of a new one, or nothing. */
  const [open, setOpen] = useState<{ key: string } | 'new' | null>(null);
  const [dirty, setDirty] = useState(false);
  const dirtyRef = useRef(false);
  /** What the owner was about to do when asked whether to discard a changed form. */
  const [pending, setPending] = useState<{ go: () => void } | null>(null);
  const discardDialogRef = useRef<HTMLDialogElement>(null);

  const markDirty = useCallback((value: boolean) => {
    dirtyRef.current = value;
    setDirty(value);
  }, []);

  // The installed copies only add to the list; the list stands without them.
  const loadAlignment = useCallback(async () => {
    try {
      setAlignment(await readAlignment());
    } catch {
      setAlignment(null);
    }
  }, []);

  const load = useCallback(async () => {
    setError(null);
    try {
      const response = await fetch('/api/skills');
      if (!response.ok) throw await daemonAnswer(response);
      setSkills(((await response.json()) as { data: SkillListEntry[] }).data);
    } catch (failure) {
      setError(describeReadFailure(failure));
    } finally {
      setLoading(false);
    }
    // The use of a skill only adds to the list; the list stands without it.
    try {
      const response = await fetch('/api/pipelines?includeArchived=true');
      setUsage(
        response.ok
          ? skillUsage(((await response.json()) as { data: UsingPipeline[] }).data)
          : null,
      );
    } catch {
      setUsage(null);
    }
    await loadAlignment();
  }, [loadAlignment]);

  useEffect(() => {
    void load();
  }, [load]);

  const guard = useCallback<SkillsLeaveGuard>((go) => {
    if (dirtyRef.current) setPending({ go });
    else go();
  }, []);

  useEffect(() => {
    if (!leaveGuard) return undefined;
    leaveGuard.current = guard;
    return () => {
      leaveGuard.current = null;
    };
  }, [leaveGuard, guard]);

  // Closing or reloading the page: the browser asks with its own question.
  useEffect(() => {
    if (!dirty) return undefined;
    const ask = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', ask);
    return () => window.removeEventListener('beforeunload', ask);
  }, [dirty]);

  // A real modal, like the archive confirmation: focus and Escape stay inside it while it is open.
  useEffect(() => {
    const dialog = discardDialogRef.current;
    if (!pending || !dialog || dialog.open) return;
    if (typeof dialog.showModal === 'function') {
      dialog.showModal();
    } else {
      // Fallback for test or server environments without <dialog> support.
      dialog.setAttribute('open', 'true');
    }
  }, [pending]);

  const show = (next: { key: string } | 'new' | null) => {
    markDirty(false);
    setOpen(next);
  };

  // A skill asked for from outside opens as one chosen in the list does: a changed form is asked about.
  const requestedId = openRequest?.id;
  const requestedKey = openRequest?.key;
  const requestTaken = useRef(onOpenRequestTaken);
  requestTaken.current = onOpenRequestTaken;
  useEffect(() => {
    if (requestedKey === undefined) return;
    guard(() => {
      markDirty(false);
      setOpen({ key: requestedKey });
    });
    requestTaken.current?.();
  }, [requestedId, requestedKey, guard, markDirty]);

  const discard = () => {
    const go = pending?.go;
    setPending(null);
    markDirty(false);
    go?.();
  };

  return (
    <>
      {error && (
        <p role="alert" data-testid="skills-error">
          Skills: {error}{' '}
          <button type="button" data-testid="skills-retry" onClick={() => void load()}>
            Try again
          </button>
        </p>
      )}
      {open === 'new' && (
        <NewSkillForm
          onDirtyChange={markDirty}
          onCancel={() => guard(() => show(null))}
          onCreated={(key) => {
            show({ key });
            void load();
          }}
        />
      )}
      {open && open !== 'new' && (
        <SkillPage
          key={open.key}
          skillKey={open.key}
          guard={guard}
          onDirtyChange={markDirty}
          onSaved={() => void load()}
          onAligned={() => void loadAlignment()}
          onClose={() => guard(() => show(null))}
        />
      )}
      {open !== 'new' && (
        <button type="button" data-testid="skill-new" onClick={() => guard(() => show('new'))}>
          New skill
        </button>
      )}
      {loading && (
        <p className="cockpit-card" data-testid="skills-loading">
          Loading skills…
        </p>
      )}
      {!loading && !error && skills.length === 0 && (
        <p className="cockpit-card" data-testid="skills-empty">
          No skills are stored.
        </p>
      )}
      {usage === null && skills.length > 0 && (
        <p role="note" data-testid="skills-usage-unread">
          Where the skills are used could not be read: the pipelines did not load.
        </p>
      )}
      {alignment === null && skills.length > 0 && (
        <p role="note" data-testid="skills-alignment-unread">
          How the skills stand in the agents’ folders could not be read.
        </p>
      )}
      <div className="cockpit-grid">
        {skills.map((skill) => {
          const uses = usage?.[skill.key] ?? [];
          return (
            <div key={skill.key} className="cockpit-card" data-testid={`skill-card-${skill.key}`}>
              <h3>{skill.name}</h3>
              <p data-testid={`skill-key-${skill.key}`}>
                <code>{skill.key}</code>
                {skill.isBuiltin && (
                  <>
                    {' '}
                    <span className="status-pill status-pill--ready">Built-in</span>
                  </>
                )}
              </p>
              <p>{skill.description}</p>
              <p data-testid={`skill-version-${skill.key}`}>
                version {skill.version} · last change {savedAt(skill.updatedAt)}
              </p>
              {usage && uses.length === 0 && (
                <p data-testid={`skill-unused-${skill.key}`}>Not used by any pipeline.</p>
              )}
              {uses.length > 0 && (
                <ul className="skill-usage-list" data-testid={`skill-usage-${skill.key}`}>
                  {uses.map((use) => (
                    <li key={`${use.pipelineId}-${use.phase}`}>
                      {use.pipeline} · {use.phase}
                      {use.archived ? ' · archived' : ''}
                    </li>
                  ))}
                </ul>
              )}
              {alignment && <SkillStandings agents={alignment} skillKey={skill.key} />}
              <div className="pipeline-actions">
                <button
                  type="button"
                  data-testid={`skill-open-${skill.key}`}
                  disabled={open !== null && open !== 'new' && open.key === skill.key}
                  onClick={() => guard(() => show({ key: skill.key }))}
                >
                  Open
                </button>
              </div>
            </div>
          );
        })}
      </div>
      {pending && (
        <dialog
          ref={discardDialogRef}
          aria-labelledby="skill-discard-title"
          className="cockpit-card skill-discard-dialog"
          data-testid="skill-discard-dialog"
          onCancel={(event) => {
            event.preventDefault();
            setPending(null);
          }}
        >
          <h3 id="skill-discard-title">Discard the changes?</h3>
          <p>The form has changes that are not saved. Leaving it now drops them.</p>
          <div className="pipeline-actions">
            <button type="button" data-testid="skill-discard-keep" onClick={() => setPending(null)}>
              Keep editing
            </button>
            <button type="button" data-testid="skill-discard-confirm" onClick={discard}>
              Discard the changes
            </button>
          </div>
        </dialog>
      )}
    </>
  );
}
