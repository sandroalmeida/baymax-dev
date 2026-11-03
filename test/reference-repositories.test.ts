import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DatabaseManager,
  DEFAULT_MIGRATIONS,
  MigrationRunner,
  ProjectStore,
} from '../src/db/index.js';
import {
  MAX_REFERENCE_REPOSITORIES,
  currentReferenceRepositories,
  validateReferenceRepository,
} from '../src/db/projects.js';
import { migration025 } from '../src/db/migrations/025_project_reference_repositories.js';
import { DEFAULT_SKILL_SEEDS } from '../src/db/seeds/skills.js';
import {
  REFERENCE_REPOSITORIES_LABEL,
  withReferenceRepositories,
} from '../src/orchestrator/phases/referenceRepositories.js';
import { runImplementationPhase } from '../src/orchestrator/phases/implement.js';
import { runReplyPhase } from '../src/orchestrator/phases/reply.js';
import { AgyAdapter } from '../src/supervisor/adapters/agy.js';
import { ClaudeCodeAdapter, claudeReferenceSettings } from '../src/supervisor/adapters/claude.js';
import { CodexAdapter } from '../src/supervisor/adapters/codex.js';
import { OpenCodeAdapter } from '../src/supervisor/adapters/opencode.js';
import { ClaudeConnectionRegistry } from '../src/supervisor/claudeConnections.js';
import { ProcessSupervisor } from '../src/supervisor/supervisor.js';
import type { HarnessAdapter, HarnessExecuteOptions } from '../src/supervisor/types.js';
import { createDaemonServer } from '../src/server/index.js';

const git = (cwd: string, args: string[]) =>
  execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'ignore'] });

function gitRepository(directory: string): string {
  fs.mkdirSync(directory, { recursive: true });
  git(directory, ['init', '-q']);
  return directory;
}

describe('project reference repositories', () => {
  let root: string;
  let project: string;
  let backend: string;
  let manager: DatabaseManager;
  let store: ProjectStore;
  let projectId: string;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'baymax-references-')));
    project = gitRepository(path.join(root, 'mobile'));
    backend = gitRepository(path.join(root, 'backend'));
    manager = new DatabaseManager({ dbPath: ':memory:' });
    new MigrationRunner(manager.getDatabase(), DEFAULT_MIGRATIONS).runPendingMigrations();
    store = new ProjectStore(manager.getDatabase());
    projectId = store.addProject({ path: project, isActive: true }).id;
  });

  afterEach(() => {
    manager.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  describe('validation and storage', () => {
    it('starts every project, old or new, with no references', () => {
      expect(store.getProject(projectId)!.referenceRepositories).toEqual([]);
      expect(store.listProjects()[0]!.referenceRepositories).toEqual([]);
    });

    it('stores each reference as its real path, without duplicates', () => {
      const link = path.join(root, 'backend-link');
      fs.symlinkSync(backend, link, 'dir');
      const saved = store.setReferenceRepositories(projectId, [backend, `${link}/`, link]);
      expect(saved.referenceRepositories).toEqual([backend]);
      expect(store.getProject(projectId)!.referenceRepositories).toEqual([backend]);
      expect(store.setReferenceRepositories(projectId, []).referenceRepositories).toEqual([]);
    });

    it.each([
      ['a relative path', () => 'backend', /must be absolute/],
      ['an empty path', () => '  ', /is required/],
      ['a non-string', () => 42, /is required/],
      ['a missing directory', (r: string) => path.join(r, 'missing'), /does not exist/],
      ['a file', (r: string) => path.join(r, 'backend', 'file.txt'), /not a directory/],
      ['a plain directory', (r: string) => path.join(r, 'plain'), /not a git working-tree root/],
      [
        'a folder inside another repository',
        (r: string) => path.join(r, 'backend', 'src'),
        /not a git working-tree root/,
      ],
      ['the project itself', (r: string) => path.join(r, 'mobile'), /is the project itself/],
      [
        'a repository inside the project',
        (r: string) => path.join(r, 'mobile', 'vendor', 'api'),
        /is inside the project/,
      ],
      ['a path with pattern characters', (r: string) => path.join(r, 'api*'), /permission rule/],
      ['a path with parentheses', (r: string) => path.join(r, 'api (old)'), /permission rule/],
      ['a path with a line break', (r: string) => path.join(r, 'api\nold'), /permission rule/],
    ])('rejects %s', (_label, input, message) => {
      fs.writeFileSync(path.join(backend, 'file.txt'), 'x');
      fs.mkdirSync(path.join(backend, 'src'));
      fs.mkdirSync(path.join(root, 'plain'));
      gitRepository(path.join(project, 'vendor', 'api'));
      expect(() => validateReferenceRepository(project, input(root))).toThrow(message);
      expect(() => store.setReferenceRepositories(projectId, [backend, input(root)])).toThrow(
        message,
      );
      // Nothing is saved when one path fails.
      expect(store.getProject(projectId)!.referenceRepositories).toEqual([]);
    });

    it('rejects a repository that contains the project, whose write ban would cover it', () => {
      const monorepo = gitRepository(path.join(root, 'monorepo'));
      const nested = gitRepository(path.join(monorepo, 'apps', 'mobile'));
      expect(() => validateReferenceRepository(nested, monorepo)).toThrow(/contains the project/);
    });

    it(`accepts at most ${MAX_REFERENCE_REPOSITORIES} references`, () => {
      const many = Array.from({ length: MAX_REFERENCE_REPOSITORIES + 1 }, (_, i) =>
        gitRepository(path.join(root, `repo-${i}`)),
      );
      expect(() => store.setReferenceRepositories(projectId, many)).toThrow(/at most/);
      expect(
        store.setReferenceRepositories(projectId, many.slice(1)).referenceRepositories,
      ).toHaveLength(MAX_REFERENCE_REPOSITORIES);
    });

    it('checks the saved references again at dispatch and refuses one that vanished or moved', () => {
      const saved = store.setReferenceRepositories(projectId, [backend]);
      expect(currentReferenceRepositories(saved)).toEqual([backend]);
      fs.renameSync(backend, path.join(root, 'elsewhere'));
      expect(() => currentReferenceRepositories(saved)).toThrow(
        /Reference repository of project "mobile" is no longer valid: .*does not exist/,
      );
      const other = gitRepository(path.join(root, 'other'));
      fs.symlinkSync(other, backend, 'dir');
      expect(() => currentReferenceRepositories(saved)).toThrow(/no longer resolves/);
    });

    it('rolls the column back without touching the projects', () => {
      const db = manager.getDatabase();
      migration025.down(db);
      const columns = db.prepare('PRAGMA table_info(projects)').all() as { name: string }[];
      expect(columns.map((column) => column.name)).not.toContain('reference_repositories_json');
      expect(db.prepare('SELECT path FROM projects').all()).toEqual([{ path: project }]);
      migration025.up(db);
      expect(store.getProject(projectId)!.referenceRepositories).toEqual([]);
    });
  });

  describe('the projects route', () => {
    it('saves a valid list, refuses an invalid one and an unknown project', async () => {
      const daemon = createDaemonServer({ db: manager, port: 0 });
      try {
        const put = (id: string, payload: unknown) =>
          daemon.app.inject({
            method: 'PUT',
            url: `/api/projects/${id}/reference-repositories`,
            payload: payload as Record<string, unknown>,
          });
        const saved = await put(projectId, { paths: [backend] });
        expect(saved.statusCode).toBe(200);
        expect(saved.json().data.referenceRepositories).toEqual([backend]);
        const listed = await daemon.app.inject({ method: 'GET', url: '/api/projects' });
        expect(listed.json().data.projects[0].referenceRepositories).toEqual([backend]);

        const refused = await put(projectId, { paths: [project] });
        expect(refused.statusCode).toBe(400);
        expect(refused.json().error.code).toBe('INVALID_REFERENCE_REPOSITORY');
        expect(refused.json().error.message).toMatch(/is the project itself/);
        expect((await put(projectId, { paths: backend })).statusCode).toBe(400);
        expect((await put('missing', { paths: [] })).statusCode).toBe(404);
        expect(store.getProject(projectId)!.referenceRepositories).toEqual([backend]);
      } finally {
        await daemon.app.close();
      }
    });

    it('saves the Git time limits, refuses an invalid one and an unknown project', async () => {
      const daemon = createDaemonServer({ db: manager, port: 0 });
      try {
        const put = (id: string, payload: unknown) =>
          daemon.app.inject({
            method: 'PUT',
            url: `/api/projects/${id}/git-timeouts`,
            payload: payload as Record<string, unknown>,
          });
        expect(store.getProject(projectId)).toMatchObject({
          commitTimeoutMs: null,
          pushTimeoutMs: null,
        });
        const saved = await put(projectId, { commitTimeoutMs: 600_000, pushTimeoutMs: 1_800_000 });
        expect(saved.statusCode).toBe(200);
        expect(saved.json().data).toMatchObject({
          commitTimeoutMs: 600_000,
          pushTimeoutMs: 1_800_000,
        });

        for (const pushTimeoutMs of [0, 999, 1.5, 86_400_001, '60000']) {
          const refused = await put(projectId, { pushTimeoutMs });
          expect(refused.statusCode).toBe(400);
          expect(refused.json().error.code).toBe('INVALID_GIT_TIMEOUT');
        }
        expect(store.getProject(projectId)!.pushTimeoutMs).toBe(1_800_000);
        expect((await put('missing', {})).statusCode).toBe(404);

        const cleared = await put(projectId, { pushTimeoutMs: null });
        expect(cleared.json().data).toMatchObject({ commitTimeoutMs: null, pushTimeoutMs: null });
      } finally {
        await daemon.app.close();
      }
    });
  });

  describe('the phase prompt', () => {
    it('names each reference as an owner-approved read-only input, and changes nothing without one', () => {
      expect(withReferenceRepositories('/implement-report a.html')).toBe(
        '/implement-report a.html',
      );
      expect(withReferenceRepositories('/implement-report a.html', [])).toBe(
        '/implement-report a.html',
      );
      expect(withReferenceRepositories('/implement-report a.html', ['/r/one', '/r/two'])).toBe(
        [
          '/implement-report a.html',
          '',
          REFERENCE_REPOSITORIES_LABEL,
          '- /r/one',
          '- /r/two',
          'Read them by absolute path. Never edit, create, delete or commit anything in them, and never change a report or status there.',
        ].join('\n'),
      );
    });

    it('reaches the harness from a phase runner and from a reply, in the prompt and the options', async () => {
      const task = path.join(project, 'task.html');
      fs.writeFileSync(
        task,
        '<div class="meta-row"><span><b>Status</b> <span class="badge">Ready</span></span></div>',
      );
      const calls: { prompt: string; options?: HarnessExecuteOptions }[] = [];
      const adapter: HarnessAdapter = {
        kind: 'claude',
        name: 'fake',
        resumesSessions: true,
        execute: async (prompt, _cwd, options) => {
          calls.push({ prompt, options });
          return { exitCode: 1, stdout: '', stderr: '', durationMs: 1 };
        },
      };
      await runImplementationPhase({
        taskFilePath: task,
        workingDirectory: project,
        adapter,
        skipGitCheck: true,
        referenceRepositories: [backend],
      });
      await runReplyPhase({
        phase: 'implement',
        taskFilePath: task,
        workingDirectory: project,
        adapter,
        message: 'Read the backend contracts and continue.',
        sessionId: 'session-1',
        referenceRepositories: [backend],
      });
      expect(calls[0]!.prompt).toBe(
        withReferenceRepositories(`/implement-report ${task}`, [backend]),
      );
      expect(calls[1]!.prompt).toBe(
        withReferenceRepositories('Read the backend contracts and continue.', [backend]),
      );
      for (const call of calls) expect(call.options?.referenceRepositories).toEqual([backend]);
    });
  });

  describe('harness access', () => {
    const settingsOf = (args: string[]) => {
      const at = args.indexOf('--settings');
      return at < 0 ? null : (JSON.parse(args[at + 1]!) as Record<string, unknown>);
    };

    it('gives Claude read rules and write denials for every reference, and nothing without one', () => {
      expect(JSON.parse(claudeReferenceSettings(['/r/one', '/r/two']))).toEqual({
        permissions: {
          allow: ['Read(//r/one/**)', 'Read(//r/two/**)'],
          deny: [
            'Edit(//r/one/**)',
            'Edit(//r/two/**)',
            'Write(//r/one/**)',
            'Write(//r/two/**)',
            'NotebookEdit(//r/one/**)',
            'NotebookEdit(//r/two/**)',
          ],
        },
      });
      const adapter = new ClaudeCodeAdapter({ connectionRegistry: null });
      expect(adapter.buildArgs('go')).not.toContain('--settings');
      expect(adapter.buildArgs('go', { referenceRepositories: [] })).not.toContain('--settings');
      // The denials go with every permission mode, including the unsandboxed ones.
      for (const sandbox of ['acceptEdits', 'bypassPermissions', undefined]) {
        const args = adapter.buildArgs('go', {
          referenceRepositories: [backend],
          sandbox,
          dangerouslySkipPermissions: sandbox === undefined,
        });
        expect(settingsOf(args)).toEqual(JSON.parse(claudeReferenceSettings([backend])));
        // Never a working directory: that would let edits in under acceptEdits.
        expect(args).not.toContain('--add-dir');
      }
      // A continued session gets the same rules: a resumed process starts without them.
      const resumed = adapter.buildArgs('reply', {
        referenceRepositories: [backend],
        resumeSessionId: 'session-1',
      });
      expect(settingsOf(resumed)).toEqual(JSON.parse(claudeReferenceSettings([backend])));
    });

    describe.each(['subscription', 'api'] as const)('a Claude %s phase', (billingMode) => {
      let directory: string;
      beforeEach(() => {
        directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'baymax-ref-claude-')));
      });
      afterEach(() => {
        fs.rmSync(directory, { recursive: true, force: true });
        vi.unstubAllEnvs();
      });

      it('launches with the connection flags and the reference permissions, never as a working directory', async () => {
        const keyFile = path.join(directory, 'key');
        fs.writeFileSync(keyFile, 'sk-ant-fixture', { mode: 0o600 });
        const configPath = path.join(directory, 'connections.json');
        fs.writeFileSync(
          configPath,
          JSON.stringify({
            connections: [
              {
                id: 'api',
                name: 'API',
                billingMode: 'api',
                credentialFile: keyFile,
                maxBudgetUsd: 1,
              },
            ],
          }),
        );
        const registry = new ClaudeConnectionRegistry({
          configPath,
          homeDir: directory,
          dataDir: directory,
          authRunner: async () => ({
            loggedIn: true,
            authMethod: 'claude.ai',
            apiProvider: 'firstParty',
            subscriptionType: 'max',
            email: 'owner@example.test',
            orgId: 'org',
          }),
        });
        const binary = path.join(directory, 'fixture-cli');
        fs.writeFileSync(
          binary,
          `#!/usr/bin/env node
process.stdout.write(JSON.stringify({type:'result',subtype:'success',result:'done'})+'\\n');
`,
          { mode: 0o755 },
        );
        const supervisor = new ProcessSupervisor();
        const adapter = new ClaudeCodeAdapter({
          connection: billingMode === 'api' ? 'api' : 'subscription',
          connectionRegistry: registry,
          binaryPath: binary,
          supervisor,
        });
        let args: string[] = [];
        const result = await adapter.execute('/implement-report a.html', project, {
          timeoutMs: 5000,
          referenceRepositories: [backend],
          onInvocation: (invocation) => {
            args = invocation.args;
          },
        });
        supervisor.destroy();
        expect(result.exitCode).toBe(0);
        if (billingMode === 'subscription') {
          expect(args.slice(0, 3)).toEqual(['--setting-sources', '', '--strict-mcp-config']);
          expect(args).not.toContain('--add-dir');
        } else {
          expect(args[0]).toBe('--bare');
          // Only the phase skills and the project itself are working directories.
          const added = args.flatMap((arg, i) => (arg === '--add-dir' ? [args[i + 1]] : []));
          expect(added).toEqual([path.join(directory, 'claude-api/api/phase-skills'), project]);
        }
        expect(settingsOf(args)).toEqual(JSON.parse(claudeReferenceSettings([backend])));
        expect(args.slice(-2)).toEqual(['-p', '/implement-report a.html']);
      });
    });

    it('adds nothing for Codex, Antigravity or OpenCode that could grant writes', () => {
      const options = { referenceRepositories: [backend] };
      const codex = new CodexAdapter({ sandbox: 'workspace-write' });
      expect(codex.buildArgs('go', options)).toEqual(codex.buildArgs('go'));
      const agy = new AgyAdapter();
      expect(agy.buildArgs('go', options)).toEqual(agy.buildArgs('go'));
      const opencode = new OpenCodeAdapter();
      expect(opencode.buildArgs('go', options, project)).toEqual(
        opencode.buildArgs('go', {}, project),
      );
      for (const args of [
        codex.buildArgs('go', options),
        agy.buildArgs('go', options),
        opencode.buildArgs('go', options, project),
      ])
        expect(args.join(' ')).not.toContain(backend);
    });
  });

  it('lets every phase skill read declared references and nothing else outside the root', () => {
    for (const seed of DEFAULT_SKILL_SEEDS) {
      const guard = seed.body.slice(
        seed.body.indexOf('## Repository boundary guard'),
        seed.body.indexOf('\n## ', seed.body.indexOf('## Repository boundary guard') + 1),
      );
      expect(guard, seed.key).toContain('6. Owner-approved read-only references.');
      expect(guard, seed.key).toContain('Owner-approved read-only reference repositories');
      expect(REFERENCE_REPOSITORIES_LABEL).toContain(
        'Owner-approved read-only reference repositories',
      );
      expect(guard, seed.key).toMatch(/never write, create, delete, move or commit anything there/);
      expect(guard, seed.key).toMatch(/Only the run context declares references/);
    }
  });
});
