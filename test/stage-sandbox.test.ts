import { migration023 } from '../src/db/migrations/023_claude_connections.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  DatabaseManager,
  DEFAULT_MIGRATIONS,
  ExecutionStore,
  migration014,
  migration015,
  MigrationRunner,
  PipelineStore,
  type CreatePipelineInput,
} from '../src/db/index.js';
import { resolveHarnessAdapter } from '../src/orchestrator/phases/refine.js';
import { parseStageParameters } from '../src/orchestrator/stageParameters.js';
import { seedDefaultSkills } from '../src/db/seeds/skills.js';
import { buildApp } from '../src/server/app.js';
import { PHASE_BUILTIN_SKILL, type SkillPhase } from '../src/types/phaseSkills.js';
import { ClaudeCodeAdapter } from '../src/supervisor/adapters/claude.js';
import { CodexAdapter } from '../src/supervisor/adapters/codex.js';
import { OpenCodeAdapter } from '../src/supervisor/adapters/opencode.js';
import { stageCommand } from '../src/supervisor/compatibility.js';
import {
  InvalidStageSandboxError,
  SANDBOX_SETTINGS,
  UNSANDBOXED_MODES,
  sandboxArgs,
  sandboxFlag,
  sandboxModes,
  sandboxProblem,
} from '../src/types/sandbox.js';

const CODEX_MODES = ['read-only', 'workspace-write', 'danger-full-access'];
const CLAUDE_MODES = ['acceptEdits', 'auto', 'bypassPermissions', 'manual', 'dontAsk', 'plan'];
/** Things that are arguments or other harnesses' modes, never a mode of the harness under test. */
const NOT_A_MODE = [
  '--dangerously-bypass-approvals-and-sandbox',
  'danger-full-access --dangerously-bypass-approvals-and-sandbox',
  'Read-Only',
  'full',
  ' ',
];

const columns = (db: ReturnType<DatabaseManager['getDatabase']>, table: string) =>
  (db.prepare(`PRAGMA table_info('${table}')`).all() as { name: string }[]).map(
    (column) => column.name,
  );

const stages = (overrides: Partial<CreatePipelineInput> = {}): CreatePipelineInput => ({
  name: 'Sandboxed',
  refine: { harness: 'claude', model: 'claude-opus-5-5' },
  implement: { harness: 'codex', model: 'gpt-6.1-sol' },
  review: { harness: 'codex', model: 'gpt-6.1-sol' },
  rework: { harness: 'claude', model: 'claude-opus-5-5' },
  ...overrides,
});

describe('Stage sandbox setting (M8.1·4)', () => {
  describe('the list of modes', () => {
    it('is what each CLI lists, under the flag that carries it', () => {
      expect(SANDBOX_SETTINGS.codex).toEqual({ flag: '--sandbox', modes: CODEX_MODES });
      expect(SANDBOX_SETTINGS.claude).toEqual({ flag: '--permission-mode', modes: CLAUDE_MODES });
      expect(UNSANDBOXED_MODES).toEqual(['danger-full-access', 'bypassPermissions']);
    });

    it('gives a harness its own list, and none to OpenCode or home-lab', () => {
      expect(sandboxModes('codex')).toEqual(CODEX_MODES);
      expect(sandboxModes('claude')).toEqual(CLAUDE_MODES);
      expect(sandboxModes('claude-code')).toEqual(CLAUDE_MODES);
      expect(sandboxModes('Codex ')).toEqual(CODEX_MODES);
      expect(sandboxFlag('claude-code')).toBe('--permission-mode');
      for (const harness of ['opencode', 'homelab', '']) {
        expect(sandboxModes(harness)).toEqual([]);
        expect(sandboxFlag(harness)).toBeNull();
      }
    });

    it('accepts every listed mode for its harness and nothing else', () => {
      for (const mode of CODEX_MODES) expect(sandboxProblem('codex', mode)).toBeNull();
      for (const mode of CLAUDE_MODES) expect(sandboxProblem('claude', mode)).toBeNull();
      // Unset is always fine.
      for (const harness of ['codex', 'claude', 'opencode', 'homelab']) {
        expect(sandboxProblem(harness, undefined)).toBeNull();
        expect(sandboxProblem(harness, null)).toBeNull();
      }
      // One harness's mode is not another's.
      for (const mode of CLAUDE_MODES) expect(sandboxProblem('codex', mode)).toMatch(/not valid/);
      for (const mode of CODEX_MODES) expect(sandboxProblem('claude', mode)).toMatch(/not valid/);
      for (const value of [...NOT_A_MODE, '', 42, {}, ['read-only']]) {
        expect(sandboxProblem('codex', value)).toMatch(/not valid for harness "codex"/);
      }
      for (const mode of [...CODEX_MODES, ...CLAUDE_MODES]) {
        expect(sandboxProblem('opencode', mode)).toBe(
          'harness "opencode" accepts no sandbox setting',
        );
        expect(sandboxProblem('homelab', mode)).toMatch(/accepts no sandbox setting/);
      }
    });

    it('turns a mode into exactly its flag and value, and nothing into nothing', () => {
      expect(sandboxArgs('codex', undefined)).toEqual([]);
      expect(sandboxArgs('codex', null)).toEqual([]);
      expect(sandboxArgs('codex', '')).toEqual([]);
      expect(sandboxArgs('opencode', undefined)).toEqual([]);
      expect(sandboxArgs('codex', 'workspace-write')).toEqual(['--sandbox', 'workspace-write']);
      expect(sandboxArgs('claude-code', 'plan')).toEqual(['--permission-mode', 'plan']);
      for (const value of NOT_A_MODE) {
        expect(() => sandboxArgs('codex', value)).toThrow(InvalidStageSandboxError);
        expect(() => sandboxArgs('claude', value)).toThrow(InvalidStageSandboxError);
      }
      expect(() => sandboxArgs('opencode', 'read-only')).toThrow(/accepts no sandbox setting/);
    });
  });

  describe('adapter arguments', () => {
    it.each(CODEX_MODES)('Codex issues --sandbox %s', (mode) => {
      const adapter = new CodexAdapter({
        model: 'gpt-6.1-sol',
        reasoningEffort: 'high',
        sandbox: mode,
      });
      expect(adapter.buildArgs('/review-report docs/tasks/a.html')).toEqual([
        'exec',
        '--model',
        'gpt-6.1-sol',
        '-c',
        'model_reasoning_effort="high"',
        '--sandbox',
        mode,
        '--json',
        '/review-report docs/tasks/a.html',
      ]);
      adapter.dispose();
    });

    it.each(CLAUDE_MODES)('Claude issues --permission-mode %s', (mode) => {
      const adapter = new ClaudeCodeAdapter({
        model: 'claude-opus-5-5',
        reasoningEffort: 'high',
        sandbox: mode,
      });
      expect(adapter.buildArgs('/refine-report docs/tasks/a.html')).toEqual([
        '--model',
        'claude-opus-5-5',
        '--effort',
        'high',
        '--permission-mode',
        mode,
        '--output-format',
        'stream-json',
        '--verbose',
        '-p',
        '/refine-report docs/tasks/a.html',
      ]);
      adapter.dispose();
    });

    it('issues the same command as before when no mode is set', () => {
      const codex = new CodexAdapter({ model: 'gpt-6.1-sol', reasoningEffort: 'high' });
      const claude = new ClaudeCodeAdapter({ model: 'claude-opus-5-5', reasoningEffort: 'high' });
      expect(codex.buildArgs('p')).toEqual([
        'exec',
        '--model',
        'gpt-6.1-sol',
        '-c',
        'model_reasoning_effort="high"',
        '--json',
        'p',
      ]);
      expect(claude.buildArgs('p')).toEqual([
        '--model',
        'claude-opus-5-5',
        '--effort',
        'high',
        '--output-format',
        'stream-json',
        '--verbose',
        '-p',
        'p',
      ]);
      expect(codex.buildArgs('p').join(' ')).not.toContain('sandbox');
      expect(claude.buildArgs('p').join(' ')).not.toContain('permission');
      codex.dispose();
      claude.dispose();
    });

    it('refuses to build a command line from a value that is not a listed mode', () => {
      for (const value of NOT_A_MODE) {
        const codex = new CodexAdapter({ sandbox: value });
        const claude = new ClaudeCodeAdapter({ sandbox: value });
        expect(() => codex.buildArgs('p')).toThrow(InvalidStageSandboxError);
        expect(() => claude.buildArgs('p')).toThrow(InvalidStageSandboxError);
        codex.dispose();
        claude.dispose();
      }
      // A Claude mode is not a Codex mode.
      const crossed = new CodexAdapter({ sandbox: 'bypassPermissions' });
      expect(() => crossed.buildArgs('p')).toThrow(/not valid for harness "codex"/);
      crossed.dispose();
    });

    it('emits its flags in the order the preflight checks them', () => {
      const flagsOf = (args: string[]) => args.filter((arg) => arg.startsWith('-'));
      const codexStage = { harness: 'codex', model: 'm', effort: 'high', sandbox: 'read-only' };
      const claudeStage = { harness: 'claude', model: 'm', effort: 'high', sandbox: 'plan' };
      expect(
        flagsOf(
          new CodexAdapter({ sandbox: 'read-only' }).buildArgs('p', {
            model: 'm',
            reasoningEffort: 'high',
            // A phase run asks for the outcome report; the preflight checks that flag too.
            outputSchemaPath: '/data/schemas/report.json',
          }),
        ),
      ).toEqual(stageCommand(codexStage)!.flags);
      expect(
        flagsOf(
          new ClaudeCodeAdapter({ sandbox: 'plan' }).buildArgs('p', {
            model: 'm',
            reasoningEffort: 'high',
            outputSchema: { type: 'object' },
          }),
        ),
      ).toEqual(stageCommand(claudeStage)!.flags);
    });
  });

  describe('preflight', () => {
    it('checks the sandbox flag only for a stage that sets a mode', () => {
      expect(stageCommand({ harness: 'codex', model: 'm' })!.flags).toEqual([
        '--model',
        '--output-schema',
        '--json',
      ]);
      expect(stageCommand({ harness: 'codex', model: 'm', sandbox: 'read-only' })!.flags).toEqual([
        '--model',
        '--sandbox',
        '--output-schema',
        '--json',
      ]);
      expect(stageCommand({ harness: 'claude', model: 'm' })!.flags).not.toContain(
        '--permission-mode',
      );
      expect(stageCommand({ harness: 'claude-code', model: 'm', sandbox: 'plan' })!.flags).toEqual([
        '--model',
        '--permission-mode',
        '--json-schema',
        '--output-format',
        '--verbose',
        '-p',
      ]);
    });
  });

  describe('dispatch', () => {
    it('hands a stage’s mode to the Claude and Codex adapters', () => {
      const codex = resolveHarnessAdapter({
        harness: 'codex',
        model: 'gpt-6.1-sol',
        sandbox: 'danger-full-access',
      }) as CodexAdapter;
      const claude = resolveHarnessAdapter({
        harness: 'claude-code',
        model: 'claude-opus-5-5',
        sandbox: 'acceptEdits',
      }) as ClaudeCodeAdapter;
      expect(codex.buildArgs('p')).toEqual([
        'exec',
        '--model',
        'gpt-6.1-sol',
        '--sandbox',
        'danger-full-access',
        '--json',
        'p',
      ]);
      expect(claude.buildArgs('p').slice(0, 4)).toEqual([
        '--model',
        'claude-opus-5-5',
        '--permission-mode',
        'acceptEdits',
      ]);
      codex.dispose();
      claude.dispose();
    });

    it('stops a stored value its harness does not list before any adapter exists', () => {
      for (const stage of [
        { harness: 'codex', model: 'm', sandbox: '--dangerously-bypass-approvals-and-sandbox' },
        { harness: 'codex', model: 'm', sandbox: 'bypassPermissions' },
        { harness: 'claude', model: 'm', sandbox: 'danger-full-access' },
        { harness: 'opencode', model: 'm', sandbox: 'read-only' },
        { harness: 'homelab', model: 'gemma-4-26b', sandbox: 'workspace-write' },
      ]) {
        expect(() => resolveHarnessAdapter(stage)).toThrow(InvalidStageSandboxError);
        expect(() => resolveHarnessAdapter(stage)).toThrow(
          new RegExp(
            stage.harness === 'codex' || stage.harness === 'claude' ? stage.sandbox : 'accepts no',
          ),
        );
      }
    });

    it('uses native OpenCode JSON mode without a sandbox flag', () => {
      const adapter = resolveHarnessAdapter({ harness: 'opencode', model: 'opencode/big-pickle' });
      expect(adapter).toBeInstanceOf(OpenCodeAdapter);
      expect((adapter as OpenCodeAdapter).buildArgs('p')).toEqual([
        'run',
        '--model',
        'opencode/big-pickle',
        '--format',
        'json',
        '--',
        'p',
      ]);
      (adapter as OpenCodeAdapter).dispose();
    });

    it('still rejects permission keys in free-form parameters', () => {
      for (const parameters of [
        { sandbox: 'danger-full-access' },
        { dangerouslySkipPermissions: true },
        { extraArgs: ['--sandbox', 'danger-full-access'] },
        { permissionMode: 'bypassPermissions' },
        { env: { CODEX_SANDBOX: 'off' } },
      ]) {
        expect(() => parseStageParameters(parameters)).toThrow(/unsupported key/);
      }
    });
  });

  describe('pipeline store', () => {
    let dbManager: DatabaseManager;
    let store: PipelineStore;

    beforeEach(() => {
      dbManager = new DatabaseManager({ dbPath: ':memory:' });
      new MigrationRunner(dbManager.getDatabase(), DEFAULT_MIGRATIONS).runPendingMigrations();
      store = new PipelineStore(dbManager.getDatabase());
    });

    afterEach(() => {
      dbManager.close();
    });

    it('saves and returns each stage’s mode, and leaves an unset stage without the field', () => {
      const created = store.createPipeline(
        stages({
          refine: { harness: 'claude', model: 'claude-opus-5-5', sandbox: 'acceptEdits' },
          review: { harness: 'codex', model: 'gpt-6.1-sol', sandbox: 'danger-full-access' },
        }),
      );
      expect(created.refine.sandbox).toBe('acceptEdits');
      expect(created.review.sandbox).toBe('danger-full-access');
      expect(created.implement).not.toHaveProperty('sandbox');
      expect(created.rework).not.toHaveProperty('sandbox');
      expect(store.getPipeline(created.id)).toEqual(created);
    });

    it('sets a mode with an update, keeps it through an unrelated one, and clears it with null', () => {
      const { id } = store.createPipeline(stages());
      expect(store.updatePipeline(id, { review: { sandbox: 'workspace-write' } }).review).toEqual({
        harness: 'codex',
        model: 'gpt-6.1-sol',
        sandbox: 'workspace-write',
        skill: 'review-report',
      });
      // An edit to other fields, or to another stage, leaves it alone.
      expect(store.updatePipeline(id, { review: { effort: 'high' } }).review.sandbox).toBe(
        'workspace-write',
      );
      expect(
        store.updatePipeline(id, { name: 'Renamed', refine: { effort: 'low' } }).review.sandbox,
      ).toBe('workspace-write');
      const cleared = store.updatePipeline(id, { review: { sandbox: null } });
      expect(cleared.review).toEqual({
        harness: 'codex',
        model: 'gpt-6.1-sol',
        effort: 'high',
        skill: 'review-report',
      });
      expect(cleared.review).not.toHaveProperty('sandbox');
    });

    it('refuses a mode its stage’s harness does not list, on create and on update', () => {
      expect(() =>
        store.createPipeline(
          stages({ review: { harness: 'codex', model: 'gpt-6.1-sol', sandbox: 'plan' } }),
        ),
      ).toThrow('Pipeline stage "review": sandbox "plan" is not valid for harness "codex"');
      expect(() =>
        store.createPipeline(
          stages({ implement: { harness: 'opencode', model: 'x', sandbox: 'read-only' } }),
        ),
      ).toThrow('Pipeline stage "implement": harness "opencode" accepts no sandbox setting');
      const { id } = store.createPipeline(stages());
      expect(() => store.updatePipeline(id, { refine: { sandbox: 'read-only' } })).toThrow(
        /not valid for harness "claude"/,
      );
      expect(store.getPipeline(id)!.refine).not.toHaveProperty('sandbox');
    });

    it('refuses a harness change that would keep the old harness’s mode', () => {
      const { id } = store.createPipeline(
        stages({ review: { harness: 'codex', model: 'gpt-6.1-sol', sandbox: 'read-only' } }),
      );
      expect(() =>
        store.updatePipeline(id, { review: { harness: 'claude', model: 'claude-opus-5-5' } }),
      ).toThrow(/sandbox "read-only" is not valid for harness "claude"/);
      expect(() =>
        store.updatePipeline(id, { review: { harness: 'opencode', model: 'x' } }),
      ).toThrow(/accepts no sandbox setting/);
      expect(store.getPipeline(id)!.review.harness).toBe('codex');
      // The same request may clear it, or set one of the new harness's modes.
      expect(
        store.updatePipeline(id, {
          review: { harness: 'claude', model: 'claude-opus-5-5', sandbox: 'plan' },
        }).review.sandbox,
      ).toBe('plan');
      expect(
        store.updatePipeline(id, { review: { harness: 'opencode', model: 'x', sandbox: null } })
          .review,
      ).toEqual({ harness: 'opencode', model: 'x', skill: 'review-report' });
    });

    it('saves each stage’s own mode on every save path: create, update, and either as the default', () => {
      const FOUR = {
        refine: { harness: 'claude', model: 'claude-opus-5-5', sandbox: 'acceptEdits' },
        implement: { harness: 'codex', model: 'gpt-6.1-sol', sandbox: 'workspace-write' },
        review: { harness: 'codex', model: 'gpt-6.1-sol', sandbox: 'read-only' },
        rework: { harness: 'claude', model: 'claude-opus-5-5', sandbox: 'plan' },
      };
      const modes = (id: string) => {
        const saved = store.getPipeline(id)!;
        return [saved.refine, saved.implement, saved.review, saved.rework].map(
          (stage) => stage.sandbox,
        );
      };
      const expected = ['acceptEdits', 'workspace-write', 'read-only', 'plan'];

      const plain = store.createPipeline(stages({ name: 'Plain', ...FOUR }));
      expect(modes(plain.id)).toEqual(expected);
      const asDefault = store.createPipeline(stages({ name: 'Default', ...FOUR, isDefault: true }));
      expect(asDefault.isDefault).toBe(true);
      expect(modes(asDefault.id)).toEqual(expected);

      // Update: four other modes, each on its own stage, without and with becoming the default.
      const changed = {
        refine: { sandbox: 'plan' },
        implement: { sandbox: 'read-only' },
        review: { sandbox: 'danger-full-access' },
        rework: { sandbox: 'auto' },
      };
      const after = ['plan', 'read-only', 'danger-full-access', 'auto'];
      store.updatePipeline(asDefault.id, changed);
      expect(modes(asDefault.id)).toEqual(after);
      const bare = store.createPipeline(stages({ name: 'Bare' }));
      store.updatePipeline(bare.id, { ...changed, isDefault: true });
      expect(store.getPipeline(bare.id)!.isDefault).toBe(true);
      expect(modes(bare.id)).toEqual(after);
      // The first pipeline was not touched by any of it.
      expect(modes(plain.id)).toEqual(expected);
    });

    describe('when the sandbox write fails', () => {
      /** Makes the statement that writes the stage sandboxes fail, as a full disk would. */
      const failSandboxWrites = () =>
        dbManager.getDatabase().exec(`
          CREATE TRIGGER fail_sandbox_write BEFORE UPDATE OF review_sandbox ON pipelines
          BEGIN SELECT RAISE(ABORT, 'disk full'); END;
        `);
      const rows = () =>
        dbManager.getDatabase().prepare('SELECT * FROM pipelines ORDER BY name').all() as Record<
          string,
          unknown
        >[];

      it.each([false, true])(
        'saves nothing of a new pipeline (as the default: %s)',
        (isDefault) => {
          const keeper = store.createPipeline(stages({ name: 'Keeper', isDefault: true }));
          failSandboxWrites();
          const before = rows();

          expect(() =>
            store.createPipeline(
              stages({
                name: 'Half',
                isDefault,
                review: { harness: 'codex', model: 'gpt-6.1-sol', sandbox: 'read-only' },
              }),
            ),
          ).toThrow(/disk full/);

          // No row without its mode, and the default has not moved.
          expect(rows()).toEqual(before);
          expect(store.getPipelineByName('Half')).toBeNull();
          expect(store.getPipeline(keeper.id)!.isDefault).toBe(true);
        },
      );

      it.each([false, true])(
        'changes nothing of an existing pipeline (as the default: %s)',
        (isDefault) => {
          store.createPipeline(stages({ name: 'Keeper', isDefault: true }));
          const { id } = store.createPipeline(
            stages({ review: { harness: 'codex', model: 'gpt-6.1-sol', sandbox: 'read-only' } }),
          );
          failSandboxWrites();
          const before = rows();

          // A rename, a harness change and a new mode in one request.
          expect(() =>
            store.updatePipeline(id, {
              name: 'Renamed',
              review: { harness: 'claude', model: 'claude-opus-5-5', sandbox: 'plan' },
              ...(isDefault ? { isDefault: true } : {}),
            }),
          ).toThrow(/disk full/);

          // Not the new name with the old mode, nor the new harness with the old mode.
          expect(rows()).toEqual(before);
          expect(store.getPipeline(id)!.review).toEqual({
            harness: 'codex',
            model: 'gpt-6.1-sol',
            sandbox: 'read-only',
            skill: 'review-report',
          });
          expect(store.getPipeline(id)!.name).toBe('Sandboxed');
        },
      );
    });

    it('copies the modes into a clone', () => {
      const { id } = store.createPipeline(
        stages({ review: { harness: 'codex', model: 'gpt-6.1-sol', sandbox: 'read-only' } }),
      );
      const clone = store.clonePipeline(id);
      expect(clone.review.sandbox).toBe('read-only');
      expect(clone.refine).not.toHaveProperty('sandbox');
    });

    it('gives no built-in pipeline a mode', async () => {
      const { seedDefaultPipelines } = await import('../src/db/index.js');
      seedDefaultPipelines(dbManager.getDatabase());
      const builtins = store.listPipelines().filter((pipeline) => pipeline.isBuiltin);
      expect(builtins.length).toBeGreaterThan(0);
      for (const pipeline of builtins) {
        for (const name of ['refine', 'implement', 'review', 'rework'] as const) {
          expect(pipeline[name]).not.toHaveProperty('sandbox');
        }
      }
    });
  });

  describe('migrations', () => {
    let dbManager: DatabaseManager;

    beforeEach(() => {
      dbManager = new DatabaseManager({ dbPath: ':memory:' });
    });

    afterEach(() => {
      dbManager.close();
    });

    const migrate = (upTo: number) =>
      new MigrationRunner(
        dbManager.getDatabase(),
        DEFAULT_MIGRATIONS.filter((migration) => migration.id <= upTo),
      ).runPendingMigrations();

    it('014 adds the four stage columns, leaves every existing stage unset, and drops them again', () => {
      migrate(13);
      const db = dbManager.getDatabase();
      const store = new PipelineStore(db);
      // Before the columns exist, the store still creates, updates and clones a pipeline.
      const before = store.createPipeline(stages({ name: 'Old' }));
      store.updatePipeline(before.id, { review: { effort: 'high' } });
      store.clonePipeline(before.id);

      migration014.up(db);
      expect(columns(db, 'pipelines')).toEqual(
        expect.arrayContaining([
          'refine_sandbox',
          'implement_sandbox',
          'review_sandbox',
          'rework_sandbox',
        ]),
      );
      for (const pipeline of store.listPipelines()) {
        for (const name of ['refine', 'implement', 'review', 'rework'] as const) {
          expect(pipeline[name]).not.toHaveProperty('sandbox');
        }
      }
      expect(
        db
          .prepare(
            `SELECT COUNT(*) AS n FROM pipelines WHERE refine_sandbox IS NOT NULL
               OR implement_sandbox IS NOT NULL OR review_sandbox IS NOT NULL
               OR rework_sandbox IS NOT NULL`,
          )
          .get(),
      ).toEqual({ n: 0 });
      expect(store.getPipeline(before.id)!.review).toEqual({
        harness: 'codex',
        model: 'gpt-6.1-sol',
        effort: 'high',
        skill: 'review-report',
      });

      store.updatePipeline(before.id, { review: { sandbox: 'read-only' } });
      migration014.down(db);
      expect(columns(db, 'pipelines').filter((name) => name.endsWith('_sandbox'))).toEqual([]);
      expect(store.getPipeline(before.id)!.review).not.toHaveProperty('sandbox');
      expect(store.listPipelines()).toHaveLength(2);
    });

    it('015 adds executions.sandbox and drops it again', () => {
      migrate(14);
      const db = dbManager.getDatabase();
      expect(columns(db, 'executions')).not.toContain('sandbox');
      migration015.up(db);
      expect(columns(db, 'executions')).toContain('sandbox');

      // Exercise the current store, then roll its connection extension back before 015.
      migration023.up(db);
      const store = new ExecutionStore(db);
      const base = {
        taskFile: 'docs/tasks/a.html',
        phase: 'review',
        harness: 'codex',
        model: 'gpt-6.1-sol',
        command: 'codex',
        args: [],
        cwd: '/repo',
        env: {},
      };
      store.start({ ...base, id: 'with', sandbox: 'danger-full-access' });
      store.start({ ...base, id: 'without' });
      expect(store.get('with')!.sandbox).toBe('danger-full-access');
      // None was set: the record says so with null.
      expect(store.get('without')!.sandbox).toBeNull();

      migration023.down(db);
      migration015.down(db);
      expect(columns(db, 'executions')).not.toContain('sandbox');
      expect((db.prepare('SELECT COUNT(*) AS n FROM executions').get() as { n: number }).n).toBe(2);
    });
  });

  describe('routes', () => {
    let dbManager: DatabaseManager;
    let app: FastifyInstance;

    beforeEach(async () => {
      dbManager = new DatabaseManager({ dbPath: ':memory:' });
      const db = dbManager.getDatabase();
      new MigrationRunner(db).runPendingMigrations();
      seedDefaultSkills(db);
      // The route checks stage models against the catalog; register the ones used here.
      const insert = db.prepare(
        `INSERT INTO harness_models (harness, model, source, verification_status)
         VALUES (?, ?, 'registered', 'verified')`,
      );
      for (const [harness, model] of [
        ['claude', 'claude-opus-5-5'],
        ['codex', 'gpt-6.1-sol'],
        ['opencode', 'opencode/big-pickle'],
        ['homelab', 'gemma-4-26b'],
      ]) {
        insert.run(harness, model);
      }
      app = buildApp({ db: dbManager });
      await app.ready();
    });

    afterEach(async () => {
      await app.close();
      dbManager.close();
    });

    // A pipeline is created with a skill in each stage (#M8.5·2): each gets its phase's built-in.
    const post = (payload: unknown) =>
      app.inject({
        method: 'POST',
        url: '/api/pipelines',
        payload: Object.fromEntries(
          Object.entries(payload as object).map(([key, value]) => [
            key,
            key in PHASE_BUILTIN_SKILL
              ? { skill: PHASE_BUILTIN_SKILL[key as SkillPhase], ...(value as object) }
              : value,
          ]),
        ),
      });
    const put = (id: string, payload: unknown) =>
      app.inject({ method: 'PUT', url: `/api/pipelines/${id}`, payload: payload as object });
    const created = async (overrides: Partial<CreatePipelineInput> = {}) => {
      const response = await post(stages(overrides));
      expect(response.statusCode).toBe(201);
      return response.json().data as { id: string; review: { sandbox?: string } };
    };

    it('creates and returns a pipeline whose stages set a mode', async () => {
      const pipeline = await created({
        review: { harness: 'codex', model: 'gpt-6.1-sol', sandbox: 'danger-full-access' },
      });
      expect(pipeline.review.sandbox).toBe('danger-full-access');
      const listed = (await app.inject({ method: 'GET', url: '/api/pipelines' })).json().data as {
        id: string;
        review: { sandbox?: string };
        refine: object;
      }[];
      const saved = listed.find((entry) => entry.id === pipeline.id)!;
      expect(saved.review.sandbox).toBe('danger-full-access');
      expect(saved.refine).not.toHaveProperty('sandbox');
    });

    it('answers 400 for a value outside the stage’s harness list', async () => {
      for (const sandbox of ['plan', ...NOT_A_MODE.filter((value) => value.trim())]) {
        const response = await post(
          stages({ review: { harness: 'codex', model: 'gpt-6.1-sol', sandbox } }),
        );
        expect(response.statusCode).toBe(400);
        expect(response.json().error.code).toBe('BAD_REQUEST');
      }
      const response = await post(
        stages({ refine: { harness: 'claude', model: 'claude-opus-5-5', sandbox: 'read-only' } }),
      );
      expect(response.statusCode).toBe(400);
      expect(response.json().error.message).toBe(
        'Pipeline stage "refine": sandbox "read-only" is not valid for harness "claude" (allowed: acceptEdits, auto, bypassPermissions, manual, dontAsk, plan)',
      );
      // A mode is a string from the list: no array or object of arguments gets through.
      for (const sandbox of [['read-only'], { mode: 'read-only' }, 3, true]) {
        expect(
          (
            await post(
              stages({ review: { harness: 'codex', model: 'gpt-6.1-sol', sandbox } as never }),
            )
          ).statusCode,
        ).toBe(400);
      }
      expect((await app.inject({ method: 'GET', url: '/api/pipelines' })).json().data).toEqual([]);
    });

    it('answers 400 for any value on an OpenCode or home-lab stage', async () => {
      for (const [harness, model] of [
        ['opencode', 'opencode/big-pickle'],
        ['homelab', 'gemma-4-26b'],
      ]) {
        for (const sandbox of [...CODEX_MODES, ...CLAUDE_MODES]) {
          const response = await post(
            stages({ implement: { harness: harness!, model: model!, sandbox } }),
          );
          expect(response.statusCode).toBe(400);
          expect(response.json().error.message).toContain('accepts no sandbox setting');
        }
        // Without a value the same stage saves.
        expect(
          (
            await post(
              stages({ name: `Plain ${harness}`, implement: { harness: harness!, model: model! } }),
            )
          ).statusCode,
        ).toBe(201);
      }
    });

    it('sets, keeps and clears a mode through an update', async () => {
      const { id } = await created();
      const set = await put(id, { review: { sandbox: 'workspace-write' } });
      expect(set.statusCode).toBe(200);
      expect(set.json().data.review.sandbox).toBe('workspace-write');
      expect((await put(id, { name: 'Renamed' })).json().data.review.sandbox).toBe(
        'workspace-write',
      );
      const bad = await put(id, { review: { sandbox: 'bypassPermissions' } });
      expect(bad.statusCode).toBe(400);
      const cleared = await put(id, { review: { sandbox: null } });
      expect(cleared.statusCode).toBe(200);
      expect(cleared.json().data.review).toEqual({
        harness: 'codex',
        model: 'gpt-6.1-sol',
        skill: 'review-report',
      });
    });

    it('answers 400 when a harness change would keep a mode the new harness does not list', async () => {
      const { id } = await created({
        review: { harness: 'codex', model: 'gpt-6.1-sol', sandbox: 'read-only' },
      });
      const kept = await put(id, { review: { harness: 'claude', model: 'claude-opus-5-5' } });
      expect(kept.statusCode).toBe(400);
      expect(kept.json().error.message).toContain(
        'sandbox "read-only" is not valid for harness "claude"',
      );
      const moved = await put(id, {
        review: { harness: 'claude', model: 'claude-opus-5-5', sandbox: null },
      });
      expect(moved.statusCode).toBe(200);
      expect(moved.json().data.review).toEqual({
        harness: 'claude',
        model: 'claude-opus-5-5',
        skill: 'review-report',
      });
    });

    it('still refuses permission keys in free-form parameters', async () => {
      for (const parameters of [
        { sandbox: 'danger-full-access' },
        { dangerouslySkipPermissions: true },
        { extraArgs: ['--sandbox', 'danger-full-access'] },
      ]) {
        const response = await post(
          stages({ review: { harness: 'codex', model: 'gpt-6.1-sol', parameters } }),
        );
        expect(response.statusCode).toBe(400);
      }
    });

    it('lists each harness’s modes in the model catalog the editor loads', async () => {
      const catalog = (await app.inject({ method: 'GET', url: '/api/harnesses/models' })).json()
        .data.harnesses as {
        harness: string;
        sandboxModes: string[];
        unsandboxedModes: string[];
      }[];
      const byHarness = Object.fromEntries(catalog.map((entry) => [entry.harness, entry]));
      expect(byHarness.codex).toMatchObject({
        sandboxModes: CODEX_MODES,
        unsandboxedModes: ['danger-full-access'],
      });
      expect(byHarness.claude).toMatchObject({
        sandboxModes: CLAUDE_MODES,
        unsandboxedModes: ['bypassPermissions'],
      });
      expect(byHarness.opencode).toMatchObject({ sandboxModes: [], unsandboxedModes: [] });
    });
  });
});
