import React from 'react';
import { cleanup, render, waitFor } from '@testing-library/react';
import { vi } from 'vitest';
import { App, type AppProps } from '../../ui/src/App.js';
import type { ServerRunStatus } from '../../ui/src/serverRunState.js';
import type { TranscriptLine } from '../../ui/src/types/websocket.js';

/** A controllable WebSocket: tests open it, push frames into it, and drop it. */
export class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  readyState = 0;
  sent: string[] = [];
  onopen: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
  }

  static latest(): FakeWebSocket | undefined {
    return FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
  }

  open(): void {
    this.readyState = 1;
    this.onopen?.(new Event('open'));
  }

  push(frame: Record<string, unknown>): void {
    this.onmessage?.(new MessageEvent('message', { data: JSON.stringify(frame) }));
  }

  drop(code = 1006): void {
    this.readyState = 3;
    this.onclose?.({ code, reason: '', wasClean: false } as CloseEvent);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(code = 1000): void {
    this.readyState = 3;
    this.onclose?.({ code, reason: '', wasClean: true } as CloseEvent);
  }
}

/** Queue items as `GET /api/queue` returns them. */
export function stagedItems(count: number, status = 'Ready') {
  return Array.from({ length: count }, (_, index) => ({
    queueId: `q${index + 1}`,
    id: `M4.2·${index + 1}`,
    title: `Staged Task ${index + 1}`,
    status,
    type: 'feature',
    href: `m4/feature-task-${index + 1}.html`,
    milestoneId: 'm4.2',
    milestoneTitle: 'M4.2',
    order: index + 1,
    assignedPipeline: 'standard',
  }));
}

export const IDLE_RUN: ServerRunStatus = {
  runId: null,
  state: 'idle',
  projectId: null,
  taskId: null,
  phase: null,
  completedTasks: 0,
  message: null,
  skippedTaskIds: [],
  haltReason: null,
};

/** One stored version of a skill in the stand-in daemon. */
export interface FakeSkillVersion {
  version: number;
  name: string;
  description: string;
  body: string;
  createdAt: string;
}

/** How the installed copy of one skill stands for one agent in the stand-in daemon. */
export interface FakeStanding {
  status: 'aligned' | 'differs' | 'missing' | 'refused';
  /** The version the copy's marker names; the stored one for an aligned copy, none when left out. */
  installedVersion?: number | null;
  /** For `differs`: the lines the preview answers with. */
  diff?: Array<{ kind: 'same' | 'removed' | 'added'; text: string }>;
  /** For `missing`: the text that would be written. */
  rendered?: string;
  /** For `refused`: why. */
  reason?: string;
}

export interface FakeDaemon {
  projects: Array<{ id: string; name: string; path: string; isActive: boolean }>;
  activeProjectId: string | null;
  items: ReturnType<typeof stagedItems>;
  run: ServerRunStatus;
  halt: Record<string, unknown> | null;
  /**
   * Runs of other projects, after `run` in `GET /api/runs`. Their status, halt, pause, resume and
   * abort are served like `run`'s; a start or any other resolution is not.
   */
  otherRuns: Array<{ run: ServerRunStatus; halt: Record<string, unknown> | null }>;
  /** `GET/PUT /api/settings`: the limit on running projects (a PUT below 1 answers 400). */
  maxRunningProjects: number;
  /**
   * What `GET /api/projects/:id/run/availability` answers. Unset, it is worked out as the daemon
   * does from the runs above and the limit, with the daemon's sentence.
   */
  availability: { canStart: boolean; reason: string | null } | null;
  pipelines: Array<Record<string, unknown>>;
  catalog: { milestones: unknown[]; warnings?: unknown[] };
  harnesses: unknown[];
  homelab: unknown[];
  /** `GET /api/skills` entries; null answers 500, as a daemon that cannot read them. */
  skills: Array<{ key: string; name: string; isBuiltin?: boolean }> | null;
  /**
   * Every version of a skill by key, oldest first. A listed skill with versions here is answered
   * in full by `GET /api/skills/:key` and its versions; one without is 404 there, as a skill the
   * daemon cannot read. `POST /api/skills` and `PUT /api/skills/:key` write here.
   */
  skillVersions: Record<string, FakeSkillVersion[]>;
  /** When set, `POST /api/skills` and `PUT /api/skills/:key` answer with this status and message. */
  rejectSkillWrite: { status: number; message: string } | null;
  /**
   * The installed copies, by agent (`claude`, `codex`) and skill key; a skill not named here is
   * aligned. A save of a new version leaves an aligned copy behind, as `differs`. null answers
   * 500 to `GET /api/skill-alignment`, as a daemon that cannot read the folders.
   */
  alignment: Record<string, Record<string, FakeStanding>> | null;
  /** When set, `POST /api/skill-alignment/apply` answers with this status and message. */
  rejectAlign: { status: number; message: string } | null;
  /**
   * When set, `POST /api/projects/:id/run/start` answers 409 with this message and, in `error.skills`, this
   * list. Unset, a start sets the run going.
   */
  startRefusal: { message: string; skills?: Array<Record<string, string>> } | null;
  /** `GET /api/harnesses/models` harness entries. */
  modelCatalog: Array<{
    harness: string;
    efforts: string[];
    models: Array<Record<string, unknown>>;
  }>;
  /** `GET /api/executions` records, newest first; the endpoint filters them by task and project. */
  executions: Array<{ taskId?: string; projectId?: string }>;
  /** `GET /api/rate-cards`; `PUT /api/rate-cards/:model` upserts here (negative rates refused). */
  rateCards: Array<Record<string, unknown>>;
  /** JSON bodies of write requests, keyed `"METHOD url"`, in order. */
  bodies: Record<string, unknown[]>;
  /** `POST /api/harnesses/models` outcome per model: an error message fails it, else verified. */
  registerFailures: Record<string, string>;
  /** When set, `POST /api/projects/:id/activate` answers 409 with this message. */
  rejectActivation: string | null;
  /** When set, `GET /api/executions` answers with this status and message. */
  executionsError: { status: number; message: string } | null;
  /** When set, `GET /api/executions` waits this many milliseconds before it answers. */
  executionsDelayMs: number;
  /**
   * Saved transcript lines by execution ID, in sequence order. `GET
   * /api/executions/:id/transcript` pages through them as the daemon does.
   */
  transcripts: Record<string, TranscriptLine[]>;
  /** When set, the transcript endpoint answers with this status and message. */
  transcriptError: { status: number; message: string } | null;
  /** When set, `POST`/`PUT /api/pipelines…` answer 400 with this message. */
  rejectPipelineWrite: string | null;
  /** `GET /api/pipelines/:id/archive-preview` answers, keyed by pipeline id. */
  archivePreviews: Record<string, unknown>;
  /**
   * What `POST /api/projects/:id/run/resolve` answers to a `retry` or a `reply`. Unset: unsupported, as
   * before. A refusal answers 409 with its message; an accepted one sets the run going.
   */
  resolve: { refuse: string } | { accept: true } | null;
  /** Every request fails as if the daemon were down. */
  down: boolean;
  /** Requests whose URL starts with a held prefix wait until `release(prefix)`. */
  hold(prefix: string): void;
  release(prefix: string): void;
  calls: string[];
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/** Stubs `fetch` with a daemon whose answers are read from the returned state at request time. */
export function installFakeDaemon(overrides: Partial<FakeDaemon> = {}): FakeDaemon {
  const held = new Map<string, { promise: Promise<void>; resolve: () => void }>();
  const daemon: FakeDaemon = {
    projects: [{ id: 'p1', name: 'Project One', path: '/repo/p1', isActive: true }],
    activeProjectId: 'p1',
    items: [],
    run: { ...IDLE_RUN },
    otherRuns: [],
    maxRunningProjects: 1,
    availability: null,
    halt: null,
    skills: [
      { key: 'address-report-review', name: 'address-report-review' },
      { key: 'implement-report', name: 'implement-report' },
      { key: 'refine-report', name: 'refine-report' },
      { key: 'review-report', name: 'review-report' },
    ],
    pipelines: [
      {
        id: 'standard',
        name: 'Standard Drain',
        isDefault: true,
        refine: { harness: 'claude', model: 'opus' },
        implement: { harness: 'codex', model: 'gpt' },
        review: { harness: 'codex', model: 'gpt', effort: 'max' },
        rework: { harness: 'claude', model: 'opus' },
      },
    ],
    catalog: { milestones: [] },
    harnesses: [],
    homelab: [],
    modelCatalog: [],
    executions: [],
    archivePreviews: {},
    bodies: {},
    registerFailures: {},
    skillVersions: {},
    rejectSkillWrite: null,
    alignment: {},
    rejectAlign: null,
    startRefusal: null,
    rejectPipelineWrite: null,
    rejectActivation: null,
    executionsError: null,
    executionsDelayMs: 0,
    transcripts: {},
    transcriptError: null,
    rateCards: [],
    resolve: null,
    down: false,
    hold(prefix) {
      let resolve = () => {};
      const promise = new Promise<void>((done) => (resolve = done));
      held.set(prefix, { promise, resolve });
    },
    release(prefix) {
      held.get(prefix)?.resolve();
      held.delete(prefix);
    },
    calls: [],
    ...overrides,
  };
  FakeWebSocket.instances = [];
  vi.stubGlobal('WebSocket', FakeWebSocket);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      daemon.calls.push(`${method} ${url}`);
      if (method !== 'GET' && init?.body) {
        const key = `${method} ${url}`;
        daemon.bodies[key] = [...(daemon.bodies[key] ?? []), JSON.parse(String(init.body))];
      }
      // Only the holds in place when the request arrived: one set later is for later requests.
      for (const [prefix, gate] of [...held]) if (url.startsWith(prefix)) await gate.promise;
      if (daemon.down) throw new TypeError('Failed to fetch');
      if (url === '/api/projects' && method === 'GET')
        return json({
          data: { projects: daemon.projects, activeProjectId: daemon.activeProjectId },
        });
      const activation = /^\/api\/projects\/([^/]+)\/activate$/.exec(url);
      if (activation && method === 'POST') {
        const id = decodeURIComponent(activation[1]!);
        if (daemon.rejectActivation) {
          return json({ error: { message: daemon.rejectActivation } }, 409);
        }
        if (!daemon.projects.some((project) => project.id === id)) {
          return json({ error: { message: `Unknown project ID: ${id}` } }, 404);
        }
        daemon.activeProjectId = id;
        daemon.projects = daemon.projects.map((project) => ({
          ...project,
          isActive: project.id === id,
        }));
        return json({ data: { id } });
      }
      if (/^\/api\/projects\/[^/]+\/catalogs$/.test(url))
        return json({ data: { catalog: daemon.catalog } });
      if (url.startsWith('/api/queue?')) return json({ data: { items: daemon.items } });
      if (url === '/api/pipelines' && method === 'GET')
        return json({ data: daemon.pipelines.filter((pipeline) => !pipeline.archivedAt) });
      if (url === '/api/pipelines?includeArchived=true') return json({ data: daemon.pipelines });
      const preview = /^\/api\/pipelines\/([^/]+)\/archive-preview$/.exec(url);
      if (preview && method === 'GET') {
        const id = decodeURIComponent(preview[1]!);
        const target = daemon.pipelines.find((pipeline) => pipeline.id === id);
        if (!target) return json({ error: { message: `Pipeline preset "${id}" not found` } }, 404);
        return json({
          data: daemon.archivePreviews[id] ?? {
            isDefault: Boolean(target.isDefault),
            projects: [],
          },
        });
      }
      const archive = /^\/api\/pipelines\/([^/]+)\/archive$/.exec(url);
      if (archive && method === 'POST') {
        const id = decodeURIComponent(archive[1]!);
        const body = JSON.parse(String(init?.body ?? '{}')) as { newDefaultId?: string };
        const target = daemon.pipelines.find((pipeline) => pipeline.id === id);
        if (!target) return json({ error: { message: `Pipeline preset "${id}" not found` } }, 404);
        if (target.isDefault && !body.newDefaultId)
          return json({ error: { message: 'choose a new default first' } }, 400);
        daemon.pipelines = daemon.pipelines.map((pipeline) => ({
          ...pipeline,
          ...(pipeline.id === id ? { archivedAt: '2026-10-01 00:00:00', isDefault: false } : {}),
          ...(body.newDefaultId ? { isDefault: pipeline.id === body.newDefaultId } : {}),
        }));
        return json({
          data: { pipeline: { ...target, archivedAt: '2026-10-01 00:00:00' }, removedTasks: 0 },
        });
      }
      const pipelineAction = /^\/api\/pipelines\/([^/]+)\/(clone|default|unarchive)$/.exec(url);
      if (pipelineAction && method === 'POST') {
        const [, id, action] = pipelineAction;
        const target = daemon.pipelines.find((pipeline) => pipeline.id === decodeURIComponent(id!));
        if (!target) return json({ error: { message: `Pipeline preset "${id}" not found` } }, 404);
        if (action === 'clone') {
          const copy = {
            ...target,
            id: `${target.id}-copy`,
            name: `${String(target.name)} (Copy)`,
            isDefault: false,
          };
          daemon.pipelines = [...daemon.pipelines, copy];
          return json({ data: copy }, 201);
        }
        if (action === 'default') {
          if (target.archivedAt)
            return json({ error: { message: 'Cannot set archived pipeline as the default' } }, 400);
          daemon.pipelines = daemon.pipelines.map((pipeline) => ({
            ...pipeline,
            isDefault: pipeline === target,
          }));
          return json({ data: { ...target, isDefault: true } });
        }
        daemon.pipelines = daemon.pipelines.map((pipeline) =>
          pipeline === target ? { ...pipeline, archivedAt: undefined } : pipeline,
        );
        return json({ data: { ...target, archivedAt: undefined } });
      }
      // `daemon.run` and `daemon.otherRuns`, each held by the project it names.
      const allRuns = () => [
        ...(daemon.run.projectId ? [{ run: daemon.run, halt: daemon.halt }] : []),
        ...daemon.otherRuns,
      ];
      const underWay = (run: ServerRunStatus) =>
        run.state === 'running' || run.state === 'paused' || run.state === 'halted';
      if (url === '/api/runs' && method === 'GET') return json({ data: allRuns() });
      if (url === '/api/settings' && method === 'GET')
        return json({ data: { maxRunningProjects: daemon.maxRunningProjects } });
      if (url === '/api/settings' && method === 'PUT') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { maxRunningProjects?: unknown };
        const limit = body.maxRunningProjects;
        if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1)
          return json(
            {
              error: {
                message: 'The limit on running projects must be a whole number of at least 1',
              },
            },
            400,
          );
        daemon.maxRunningProjects = limit;
        return json({ data: { maxRunningProjects: limit } });
      }
      const runRoute =
        /^\/api\/projects\/([^/]+)\/run(?:\/(halt|start|pause|resume|resolve|availability))?$/.exec(
          url,
        );
      const runProject = runRoute ? decodeURIComponent(runRoute[1]!) : null;
      const runAction = runRoute?.[2] ?? null;
      if (runAction === 'availability' && method === 'GET') {
        if (daemon.availability) return json({ data: daemon.availability });
        const own = allRuns().find((entry) => entry.run.projectId === runProject);
        if (own && underWay(own.run)) return json({ data: { canStart: false, reason: null } });
        const others = allRuns().filter(
          (entry) => entry.run.projectId !== runProject && underWay(entry.run),
        );
        if (others.length < daemon.maxRunningProjects)
          return json({ data: { canStart: true, reason: null } });
        const names = others.map((entry) => {
          const project = daemon.projects.find((candidate) => candidate.id === entry.run.projectId);
          return `"${project?.name ?? entry.run.projectId}" (${entry.run.projectId})`;
        });
        const limit = daemon.maxRunningProjects;
        return json({
          data: {
            canStart: false,
            reason:
              limit === 1 && names.length === 1
                ? `A queue run is already active for project ${names[0]}`
                : `The limit of ${limit} running project${limit === 1 ? '' : 's'} is reached: ${names.join(', ')}`,
          },
        });
      }
      // A run of another project: read, paused, resumed or aborted like `daemon.run`.
      const other = daemon.otherRuns.find((entry) => entry.run.projectId === runProject);
      if (runRoute && other && daemon.run.projectId !== runProject) {
        if (!runAction && method === 'GET') return json({ data: other.run });
        if (runAction === 'halt' && method === 'GET')
          return json({ data: { isHalted: Boolean(other.halt), currentHalt: other.halt } });
        if ((runAction === 'pause' || runAction === 'resume') && method === 'POST') {
          const from = runAction === 'pause' ? 'running' : 'paused';
          if (other.run.state !== from)
            return json({ error: { message: `No ${from} queue run to ${runAction}` } }, 409);
          other.run = { ...other.run, state: runAction === 'pause' ? 'paused' : 'running' };
          return json({ data: other.run });
        }
        const body = JSON.parse(String(init?.body ?? '{}')) as { action?: string };
        if (runAction === 'resolve' && method === 'POST' && body.action === 'abort') {
          other.run = { ...other.run, state: 'aborted' };
          other.halt = null;
          return json({ data: { message: 'aborted', run: other.run } });
        }
        return json({ error: { message: 'unsupported in fake' } }, 409);
      }
      if (runRoute && runAction !== 'start' && daemon.run.projectId !== runProject) {
        const message = `Project "${runProject}" has no queue run`;
        return json({ error: { message } }, method === 'GET' ? 404 : 409);
      }
      if (runRoute && !runAction && method === 'GET') return json({ data: daemon.run });
      if (runAction === 'halt' && method === 'GET')
        return json({ data: { isHalted: Boolean(daemon.halt), currentHalt: daemon.halt } });
      if (url === '/api/harnesses') return json(daemon.harnesses);
      if (url === '/api/homelab/health') return json({ servers: daemon.homelab });
      if ((runAction === 'pause' || runAction === 'resume') && method === 'POST') {
        const action = runAction;
        const from = action === 'pause' ? 'running' : 'paused';
        if (daemon.run.state !== from)
          return json({ error: { message: `No ${from} queue run to ${action}` } }, 409);
        daemon.run = { ...daemon.run, state: action === 'pause' ? 'paused' : 'running' };
        return json({ data: daemon.run });
      }
      if (runAction === 'resolve' && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { action?: string };
        if (body.action === 'abort') {
          daemon.run = { ...daemon.run, state: 'aborted' };
          daemon.halt = null;
          return json({ data: { message: 'aborted', run: daemon.run } });
        }
        if (daemon.resolve && 'refuse' in daemon.resolve) {
          return json({ error: { message: daemon.resolve.refuse } }, 409);
        }
        if (daemon.resolve && (body.action === 'retry' || body.action === 'reply')) {
          daemon.run = { ...daemon.run, state: 'running' };
          daemon.halt = null;
          return json({ data: { message: `resolved via ${body.action}`, run: daemon.run } });
        }
        return json({ error: { message: 'unsupported in fake' } }, 409);
      }
      if (url === '/api/harnesses/models' && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { harness: string; model: string };
        const failure = daemon.registerFailures[body.model];
        const entry = {
          model: body.model,
          source: 'registered',
          verificationStatus: failure ? 'failed' : 'verified',
          ...(failure ? { verificationError: failure } : {}),
        };
        const harness = daemon.modelCatalog.find((item) => item.harness === body.harness);
        if (harness)
          harness.models = [...harness.models.filter((m) => m.model !== body.model), entry];
        else daemon.modelCatalog.push({ harness: body.harness, efforts: [], models: [entry] });
        return json({ data: entry });
      }
      if (url === '/api/harnesses/models' || url === '/api/harnesses/models/refresh')
        return json({ data: { harnesses: daemon.modelCatalog } });
      /** A skill at one of its versions, as the daemon returns it. */
      const skillAt = (key: string, at: FakeSkillVersion, withBody: boolean) => {
        const versions = daemon.skillVersions[key]!;
        const { body, ...summary } = at;
        return {
          key,
          ...summary,
          contentHash: `hash-${key}-${at.version}`,
          isBuiltin: daemon.skills?.find((skill) => skill.key === key)?.isBuiltin ?? false,
          updatedAt: versions[versions.length - 1]!.createdAt,
          ...(withBody ? { body } : {}),
        };
      };
      if (url === '/api/skills' && method === 'GET') {
        if (!daemon.skills) return json({ error: { message: 'skills could not be read' } }, 500);
        return json({
          data: daemon.skills.map((skill) => {
            const versions = daemon.skillVersions[skill.key];
            return versions?.length
              ? skillAt(skill.key, versions[versions.length - 1]!, false)
              : skill;
          }),
        });
      }
      const skillRoute = /^\/api\/skills\/([^/]+)(?:\/versions\/([^/]+))?$/.exec(url);
      if (skillRoute && method === 'GET') {
        const key = decodeURIComponent(skillRoute[1]!);
        const versions = daemon.skillVersions[key];
        if (!versions?.length)
          return json({ error: { message: `No skill with key "${key}"` } }, 404);
        if (skillRoute[2] === undefined) {
          return json({
            data: {
              ...skillAt(key, versions[versions.length - 1]!, true),
              versions: versions.map((version) => skillAt(key, version, false)),
            },
          });
        }
        const at = versions.find((version) => String(version.version) === skillRoute[2]);
        return at
          ? json({ data: skillAt(key, at, true) })
          : json(
              {
                error: {
                  message: `No version "${skillRoute[2]}" of a skill with key "${key}"`,
                },
              },
              404,
            );
      }
      if ((url === '/api/skills' && method === 'POST') || (skillRoute && method === 'PUT')) {
        if (daemon.rejectSkillWrite) {
          return json(
            { error: { message: daemon.rejectSkillWrite.message } },
            daemon.rejectSkillWrite.status,
          );
        }
        const body = JSON.parse(String(init?.body ?? '{}')) as Partial<
          Record<'key' | 'name' | 'description' | 'body', string>
        >;
        // The daemon stores UTC to the second; one minute a version keeps the order readable.
        const stored = Object.values(daemon.skillVersions).reduce((n, list) => n + list.length, 0);
        const createdAt = `2026-10-08 12:${String(stored).padStart(2, '0')}:00`;
        if (method === 'POST') {
          const key = body.key ?? '';
          if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(key)) {
            return json(
              {
                error: {
                  message:
                    'key: Skill key must be kebab-case: lowercase letters, digits and single hyphens',
                },
              },
              400,
            );
          }
          if (daemon.skillVersions[key]?.length || daemon.skills?.some((s) => s.key === key)) {
            return json({ error: { message: `A skill with key "${key}" already exists` } }, 409);
          }
          if (!body.name?.trim()) {
            return json(
              { error: { message: 'name: Skill name is required and cannot be empty' } },
              400,
            );
          }
          const first: FakeSkillVersion = {
            version: 1,
            name: body.name.trim(),
            description: (body.description ?? '').trim(),
            body: body.body ?? '',
            createdAt,
          };
          daemon.skillVersions[key] = [first];
          daemon.skills = [...(daemon.skills ?? []), { key, name: first.name, isBuiltin: false }];
          return json({ data: skillAt(key, first, true) }, 201);
        }
        const key = decodeURIComponent(skillRoute![1]!);
        const versions = daemon.skillVersions[key];
        if (!versions?.length)
          return json({ error: { message: `No skill with key "${key}"` } }, 404);
        const current = versions[versions.length - 1]!;
        if (body.name !== undefined && !body.name.trim()) {
          return json(
            { error: { message: 'name: Skill name is required and cannot be empty' } },
            400,
          );
        }
        const next: FakeSkillVersion = {
          version: current.version + 1,
          name: body.name?.trim() ?? current.name,
          description: body.description?.trim() ?? current.description,
          body: body.body ?? current.body,
          createdAt,
        };
        // A save that changes nothing adds no version, as the daemon's store does.
        if (
          next.name === current.name &&
          next.description === current.description &&
          next.body === current.body
        ) {
          return json({ data: skillAt(key, current, true) });
        }
        versions.push(next);
        // The copies installed from the version before are now behind the stored skill.
        for (const agent of ['claude', 'codex']) {
          const copies = ((daemon.alignment ??= {})[agent] ??= {});
          if ((copies[key]?.status ?? 'aligned') === 'aligned') {
            copies[key] = {
              status: 'differs',
              installedVersion: current.version,
              diff: [
                { kind: 'removed', text: `description: "${current.description}"` },
                { kind: 'added', text: `description: "${next.description}"` },
                { kind: 'same', text: '---' },
              ],
            };
          }
        }
        return json({ data: skillAt(key, next, true) });
      }
      if (url.split('?')[0] === '/api/skill-alignment' && method === 'GET') {
        if (!daemon.alignment) {
          return json({ error: { message: 'the agents’ folders could not be read' } }, 500);
        }
        const query = new URLSearchParams(url.split('?')[1] ?? '');
        const keys = (daemon.skills ?? [])
          .map((skill) => skill.key)
          .filter((key) => !query.get('key') || key === query.get('key'));
        const stored = (key: string) => daemon.skillVersions[key]?.at(-1)?.version ?? 1;
        const agents = ['claude', 'codex', 'opencode', 'homelab']
          .filter((agent) => !query.get('agent') || agent === query.get('agent'))
          .map((agent) => {
            if (agent !== 'claude' && agent !== 'codex' && agent !== 'opencode') {
              return {
                agent,
                supported: false,
                reason: `Nothing is written for ${agent}`,
                files: [],
                skills: [],
              };
            }
            const standings = keys.map((key) => {
              const copy = daemon.alignment![agent]?.[key] ?? { status: 'aligned' as const };
              const installedVersion =
                copy.installedVersion !== undefined
                  ? copy.installedVersion
                  : copy.status === 'aligned'
                    ? stored(key)
                    : null;
              return { key, copy, registryVersion: stored(key), installedVersion };
            });
            return {
              agent,
              supported: true,
              skillsDir:
                agent === 'opencode' ? '/home/.config/opencode/skills' : `/home/.${agent}/skills`,
              files: standings.map(({ key, copy, registryVersion, installedVersion }) => ({
                key,
                file: 'SKILL.md',
                path: `/home/.${agent}/skills/${key}/SKILL.md`,
                status: copy.status === 'aligned' ? 'same' : copy.status,
                registryVersion,
                installedVersion,
                ...(copy.diff ? { diff: copy.diff } : {}),
                ...(copy.rendered !== undefined ? { rendered: copy.rendered } : {}),
                ...(copy.reason ? { reason: copy.reason } : {}),
              })),
              skills: standings.map(({ key, copy, registryVersion, installedVersion }) => ({
                key,
                status: copy.status,
                registryVersion,
                installedVersion,
                ...(copy.reason ? { reason: copy.reason } : {}),
              })),
            };
          });
        return json({ data: { agents } });
      }
      if (url === '/api/skill-alignment/apply' && method === 'POST') {
        if (daemon.rejectAlign) {
          return json(
            { error: { message: daemon.rejectAlign.message } },
            daemon.rejectAlign.status,
          );
        }
        const body = JSON.parse(String(init?.body ?? '{}')) as { agents: string[]; keys: string[] };
        const files = body.agents.flatMap((agent) =>
          body.keys.map((key) => {
            const copies = ((daemon.alignment ??= {})[agent] ??= {});
            const was = copies[key]?.status ?? 'aligned';
            copies[key] = { status: 'aligned' };
            return {
              agent,
              key,
              file: 'SKILL.md',
              path: `/home/.${agent}/skills/${key}/SKILL.md`,
              action: was === 'aligned' ? 'unchanged' : was === 'missing' ? 'created' : 'replaced',
            };
          }),
        );
        return json({
          data: {
            files,
            backupDir: files.some((file) => file.action === 'replaced')
              ? '/home/.baymax/skill-backups/20261009T120000Z'
              : null,
          },
        });
      }
      if (runAction === 'start' && method === 'POST') {
        if (daemon.startRefusal) {
          return json(
            {
              error: {
                code: 'CONFLICT',
                message: daemon.startRefusal.message,
                statusCode: 409,
                ...(daemon.startRefusal.skills ? { skills: daemon.startRefusal.skills } : {}),
              },
            },
            409,
          );
        }
        daemon.run = { ...daemon.run, state: 'running', runId: 'run-1', projectId: runProject };
        return json({ data: daemon.run }, 202);
      }
      if (url === '/api/pipelines' && method === 'POST') {
        if (daemon.rejectPipelineWrite)
          return json({ error: { message: daemon.rejectPipelineWrite } }, 400);
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        const created = { id: `p-${daemon.pipelines.length + 1}`, isDefault: false, ...body };
        daemon.pipelines = [...daemon.pipelines, created];
        return json({ data: created }, 201);
      }
      const pipelinePut = /^\/api\/pipelines\/([^/]+)$/.exec(url);
      if (pipelinePut && method === 'PUT') {
        if (daemon.rejectPipelineWrite)
          return json({ error: { message: daemon.rejectPipelineWrite } }, 400);
        const id = decodeURIComponent(pipelinePut[1]!);
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        let updated: Record<string, unknown> | undefined;
        daemon.pipelines = daemon.pipelines.map((pipeline) => {
          if (pipeline.id !== id) return pipeline;
          const merged: Record<string, unknown> = { ...pipeline, ...body };
          for (const stage of ['refine', 'implement', 'review', 'rework']) {
            if (body[stage])
              merged[stage] = { ...(pipeline[stage] as object), ...(body[stage] as object) };
          }
          updated = merged;
          return merged;
        });
        if (!updated) return json({ error: { message: `Pipeline preset "${id}" not found` } }, 404);
        return json({ data: updated });
      }
      if (url.startsWith('/api/executions?') && method === 'GET') {
        const query = new URLSearchParams(url.slice(url.indexOf('?') + 1));
        // The answer is what the daemon held when the request arrived, however late it is sent.
        const snapshot = daemon.executions;
        const failure = daemon.executionsError;
        if (daemon.executionsDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, daemon.executionsDelayMs));
        }
        if (failure) return json({ error: { message: failure.message } }, failure.status);
        const limit = Number(query.get('limit') ?? snapshot.length);
        return json({
          data: snapshot
            .filter(
              (execution) =>
                (!query.get('taskId') || execution.taskId === query.get('taskId')) &&
                (!query.get('projectId') || execution.projectId === query.get('projectId')),
            )
            .slice(0, limit),
        });
      }
      const transcript = /^\/api\/executions\/([^/?]+)\/transcript(?:\?(.*))?$/.exec(url);
      if (transcript && method === 'GET') {
        if (daemon.transcriptError) {
          return json(
            { error: { message: daemon.transcriptError.message } },
            daemon.transcriptError.status,
          );
        }
        const id = decodeURIComponent(transcript[1]!);
        const query = new URLSearchParams(transcript[2] ?? '');
        const after = Number(query.get('after') ?? 0);
        const limit = Number(query.get('limit') ?? 500);
        const rest = (daemon.transcripts[id] ?? []).filter((line) => line.seq > after);
        const lines = rest.slice(0, limit);
        const running = daemon.executions.some(
          (execution) =>
            (execution as { id?: string }).id === id &&
            (execution as { state?: string }).state === 'running',
        );
        return json({
          data: {
            executionId: id,
            running,
            lines,
            lastSeq: lines.length ? lines[lines.length - 1]!.seq : after,
            hasMore: rest.length > lines.length,
            size: JSON.stringify(daemon.transcripts[id] ?? []).length,
          },
        });
      }
      if (url === '/api/rate-cards' && method === 'GET') return json({ data: daemon.rateCards });
      const rateCard = /^\/api\/rate-cards\/([^/]+)$/.exec(url);
      if (rateCard && method === 'PUT') {
        const model = decodeURIComponent(rateCard[1]!);
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, number | null>;
        const bad = Object.entries(body).find(
          ([, value]) => typeof value !== 'number' || value < 0,
        );
        if (bad) return json({ error: { message: `${bad[0]}: must be 0 or more` } }, 400);
        const saved = { model, provider: 'custom', displayName: model, isHomelab: false, ...body };
        daemon.rateCards = [...daemon.rateCards.filter((card) => card.model !== model), saved];
        return json({ data: saved });
      }
      if (/^\/api\/queue\/[^/]+\/pipeline$/.test(url) && method === 'PUT')
        return json({ data: { items: daemon.items } });
      return json({ error: { message: `unexpected ${method} ${url}` } }, 404);
    }),
  );
  return daemon;
}

/** Renders the App against the fake daemon and waits until its projects and queue have loaded. */
export async function renderLiveApp(daemon: FakeDaemon, props: AppProps = {}) {
  const view = render(<App {...props} />);
  await waitFor(() => {
    if (!daemon.calls.includes('GET /api/runs')) throw new Error('not hydrated');
    if (daemon.activeProjectId && !daemon.calls.some((call) => call.startsWith('GET /api/queue?')))
      throw new Error('queue not loaded');
  });
  return view;
}

export function resetFakeDaemon() {
  cleanup();
  vi.unstubAllGlobals();
}
