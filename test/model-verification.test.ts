import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createDatabaseManager,
  DEFAULT_MIGRATIONS,
  HarnessModelStore,
  MigrationRunner,
  seedDefaultPipelines,
  seedDefaultSkills,
  type DatabaseManager,
} from '../src/db/index.js';
import { buildApp, createDaemonServer } from '../src/server/index.js';
import type { HarnessAdapter, HarnessExecutionResult } from '../src/supervisor/types.js';
import type { ModelVerificationOptions } from '../src/supervisor/modelVerification.js';

const OK: HarnessExecutionResult = { exitCode: 0, stdout: 'OK', stderr: '', durationMs: 5 };

/** An adapter that answers from `answer` and records where it ran. */
function fakeAdapter(answer: (model: string) => HarnessExecutionResult, cwds: string[]) {
  return (stage: { model: string }): HarnessAdapter => ({
    kind: 'claude',
    name: 'fake',
    async execute(_prompt, cwd) {
      cwds.push(cwd);
      return answer(stage.model);
    },
  });
}

describe('register and verify models (M7.2·2)', () => {
  let directory: string;
  let dbManager: DatabaseManager;
  let cwds: string[];

  const appWith = async (verification: ModelVerificationOptions) => {
    const app = buildApp({ db: dbManager, logger: false, modelVerification: verification });
    await app.ready();
    return app;
  };
  const accepting = () =>
    fakeAdapter(
      (model) =>
        model === 'claude-opus-5-5'
          ? OK
          : { exitCode: 1, stdout: '', stderr: `model ${model} not found`, durationMs: 5 },
      cwds,
    );

  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-verify-test-'));
    dbManager = createDatabaseManager({ dbPath: path.join(directory, 'test.db') });
    new MigrationRunner(dbManager.getDatabase(), DEFAULT_MIGRATIONS).runPendingMigrations();
    seedDefaultSkills(dbManager.getDatabase());
    cwds = [];
  });

  afterEach(async () => {
    dbManager.close();
    await fs.rm(directory, { recursive: true, force: true });
  });

  describe('register and verify endpoints', () => {
    it('registers a model the harness accepts as verified', async () => {
      const app = await appWith({ adapterFactory: accepting() });
      try {
        const res = await app.inject({
          method: 'POST',
          url: '/api/harnesses/models',
          payload: { harness: 'claude', model: 'claude-opus-5-5', effort: 'high' },
        });
        expect(res.statusCode).toBe(200);
        expect(res.json().data).toMatchObject({
          harness: 'claude',
          model: 'claude-opus-5-5',
          source: 'registered',
          verificationStatus: 'verified',
          verifiedAt: expect.any(String),
        });
        // Ran in a temporary directory that is gone afterwards.
        expect(cwds).toHaveLength(1);
        expect(
          cwds[0]!.startsWith(os.tmpdir()) || cwds[0]!.startsWith('/private' + os.tmpdir()),
        ).toBe(true);
        await expect(fs.access(cwds[0]!)).rejects.toThrow();
      } finally {
        await app.close();
      }
    });

    it('stores a rejected model as failed with the harness error', async () => {
      const app = await appWith({ adapterFactory: accepting() });
      try {
        const res = await app.inject({
          method: 'POST',
          url: '/api/harnesses/models',
          payload: { harness: 'claude', model: 'claude-bogus' },
        });
        expect(res.statusCode).toBe(200);
        expect(res.json().data).toMatchObject({
          verificationStatus: 'failed',
          verificationError: 'model claude-bogus not found',
        });
        expect(
          new HarnessModelStore(dbManager.getDatabase()).get('claude', 'claude-bogus'),
        ).toMatchObject({ verificationStatus: 'failed' });
      } finally {
        await app.close();
      }
    });

    it('verify re-runs the test for a catalog model and 404s an unknown one', async () => {
      let accept = false;
      const app = await appWith({
        adapterFactory: fakeAdapter(
          () => (accept ? OK : { exitCode: 1, stdout: '', stderr: 'no', durationMs: 1 }),
          cwds,
        ),
      });
      try {
        const register = await app.inject({
          method: 'POST',
          url: '/api/harnesses/models',
          payload: { harness: 'codex', model: 'gpt-6.1-sol' },
        });
        expect(register.json().data.verificationStatus).toBe('failed');
        accept = true;
        const verify = await app.inject({
          method: 'POST',
          url: '/api/harnesses/models/verify',
          payload: { harness: 'codex', model: 'gpt-6.1-sol' },
        });
        expect(verify.statusCode).toBe(200);
        expect(verify.json().data).toMatchObject({ verificationStatus: 'verified' });
        expect(verify.json().data.verificationError).toBeUndefined();

        const unknown = await app.inject({
          method: 'POST',
          url: '/api/harnesses/models/verify',
          payload: { harness: 'codex', model: 'never-registered' },
        });
        expect(unknown.statusCode).toBe(404);
      } finally {
        await app.close();
      }
    });

    it('refuses a harness Baymax has no adapter for', async () => {
      const app = await appWith({ adapterFactory: accepting() });
      try {
        const res = await app.inject({
          method: 'POST',
          url: '/api/harnesses/models',
          payload: { harness: 'unknown', model: 'gemini-3' },
        });
        expect(res.statusCode).toBe(400);
        expect(res.json().error.message).toContain('Unsupported harness');
        expect(cwds).toEqual([]);
      } finally {
        await app.close();
      }
    });
  });

  describe('through the real adapter with a fake claude CLI', () => {
    let savedPath: string | undefined;

    beforeEach(async () => {
      const bin = path.join(directory, 'bin');
      await fs.mkdir(bin);
      // Accepts one model, rejects others, hangs on "slow-model".
      await fs.writeFile(
        path.join(bin, 'claude'),
        `#!/bin/sh
if [ "$1" = "--setting-sources" ]; then shift 2; fi
if [ "$1" = "auth" ]; then
  echo '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","subscriptionType":"max","email":"fixture@example.test","orgId":"org-fixture"}'
  exit 0
fi
model=""
while [ $# -gt 0 ]; do
  if [ "$1" = "--model" ]; then model="$2"; fi
  shift
done
if [ "$model" = "slow-model" ]; then sleep 5; fi
if [ "$model" = "claude-opus-5-5" ]; then echo OK; exit 0; fi
echo "API Error: model $model not found" >&2
exit 1
`,
        { mode: 0o755 },
      );
      // Like the real codex exec: refuses to run outside a Git repository.
      await fs.writeFile(
        path.join(bin, 'codex'),
        `#!/bin/sh
if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  echo "Not inside a trusted directory and --skip-git-repo-check was not specified." >&2
  exit 1
fi
model=""
while [ $# -gt 0 ]; do
  if [ "$1" = "--model" ]; then model="$2"; fi
  shift
done
# Like codex-cli 0.144.1: stopped with SIGTERM, it exits 0.
if [ "$model" = "gpt-slow" ]; then trap 'exit 0' TERM; sleep 5 & wait; exit 0; fi
if [ "$model" = "gpt-6.1-sol" ]; then echo OK; exit 0; fi
echo "model $model is not supported" >&2
exit 1
`,
        { mode: 0o755 },
      );
      savedPath = process.env.PATH;
      process.env.PATH = `${bin}${path.delimiter}${savedPath ?? ''}`;
    });

    afterEach(() => {
      process.env.PATH = savedPath;
    });

    it('verifies an accepted model and fails a rejected one', async () => {
      const app = await appWith({ timeoutMs: 10_000 });
      try {
        const good = await app.inject({
          method: 'POST',
          url: '/api/harnesses/models',
          payload: { harness: 'claude', model: 'claude-opus-5-5' },
        });
        expect(good.json().data.verificationStatus).toBe('verified');
        const bad = await app.inject({
          method: 'POST',
          url: '/api/harnesses/models',
          payload: { harness: 'claude', model: 'claude-9' },
        });
        expect(bad.json().data).toMatchObject({
          verificationStatus: 'failed',
          verificationError: 'API Error: model claude-9 not found',
        });
      } finally {
        await app.close();
      }
    }, 20_000);

    it('verifies a codex model: the test call runs inside a Git repository', async () => {
      const app = await appWith({ timeoutMs: 10_000 });
      try {
        const res = await app.inject({
          method: 'POST',
          url: '/api/harnesses/models',
          payload: { harness: 'codex', model: 'gpt-6.1-sol', effort: 'low' },
        });
        expect(res.json().data).toMatchObject({ verificationStatus: 'verified' });
        expect(res.json().data.verificationError).toBeUndefined();
      } finally {
        await app.close();
      }
    }, 20_000);

    it('fails a codex call that exceeds the timeout even though codex exits 0 when stopped', async () => {
      const app = await appWith({ timeoutMs: 300 });
      try {
        const started = Date.now();
        const res = await app.inject({
          method: 'POST',
          url: '/api/harnesses/models',
          payload: { harness: 'codex', model: 'gpt-slow' },
        });
        expect(Date.now() - started).toBeLessThan(4_000);
        expect(res.json().data).toMatchObject({
          verificationStatus: 'failed',
          verificationError: 'Timed out after 300ms',
        });
      } finally {
        await app.close();
      }
    }, 20_000);

    it('fails a call that exceeds the timeout, within the bound', async () => {
      const app = await appWith({ timeoutMs: 300 });
      try {
        const started = Date.now();
        const res = await app.inject({
          method: 'POST',
          url: '/api/harnesses/models',
          payload: { harness: 'claude', model: 'slow-model' },
        });
        expect(Date.now() - started).toBeLessThan(4_000);
        expect(res.json().data).toMatchObject({
          verificationStatus: 'failed',
          verificationError: 'Timed out after 300ms',
        });
      } finally {
        await app.close();
      }
    }, 20_000);
  });

  describe('pipeline rule', () => {
    const stage = (model: string) => ({ harness: 'codex', model, skill: 'refine-report' });
    const body = (name: string, model: string) => ({
      name,
      refine: stage('base'),
      implement: stage('base'),
      review: stage(model),
      rework: stage('base'),
    });

    let catalog: HarnessModelStore;
    beforeEach(() => {
      catalog = new HarnessModelStore(dbManager.getDatabase());
      catalog.ensureRegistered('codex', 'base');
      catalog.ensureRegistered('codex', 'good');
      catalog.recordVerification('codex', 'good', true);
      catalog.ensureRegistered('codex', 'broken');
      catalog.recordVerification('codex', 'broken', false, 'model not supported');
    });

    it('rejects unknown and failed models and accepts unverified and verified ones', async () => {
      const app = await appWith({});
      try {
        const create = (name: string, model: string) =>
          app.inject({ method: 'POST', url: '/api/pipelines', payload: body(name, model) });

        const unknown = await create('Unknown', 'missing');
        expect(unknown.statusCode).toBe(400);
        expect(unknown.json().error.message).toBe(
          'Stage "review": model "missing" is not in the codex model catalog; register it first',
        );
        const failed = await create('Failed', 'broken');
        expect(failed.statusCode).toBe(400);
        expect(failed.json().error.message).toBe(
          'Stage "review": model "broken" failed its codex verification: model not supported',
        );
        const noAdapter = await app.inject({
          method: 'POST',
          url: '/api/pipelines',
          payload: {
            ...body('No adapter', 'base'),
            review: { skill: 'review-report', harness: 'unknown', model: 'gemini-3' },
          },
        });
        expect(noAdapter.statusCode).toBe(400);
        expect(noAdapter.json().error.message).toBe(
          'Stage "review": Unsupported harness "unknown"; supported harnesses: claude, claude-code, codex, opencode, homelab, agy',
        );
        expect((await create('Unverified', 'base')).statusCode).toBe(201);
        expect((await create('Verified', 'good')).statusCode).toBe(201);
      } finally {
        await app.close();
      }
    });

    it('checks only the stages an update sets', async () => {
      seedDefaultPipelines(dbManager.getDatabase());
      const app = await appWith({});
      try {
        // Seeded without their models in the catalog: the retired models stay untouched.
        const list = await app.inject({ method: 'GET', url: '/api/pipelines' });
        const seeded = (list.json().data as Array<{ id: string; name: string }>).find(
          (pipeline) => pipeline.name === 'Triple-Check',
        )!;
        const rename = await app.inject({
          method: 'PUT',
          url: `/api/pipelines/${seeded.id}`,
          payload: { name: 'Triple-Check (mine)', maxReviewRounds: 4 },
        });
        expect(rename.statusCode).toBe(200);

        const change = await app.inject({
          method: 'PUT',
          url: `/api/pipelines/${seeded.id}`,
          payload: { review: { model: 'missing' } },
        });
        expect(change.statusCode).toBe(400);
        expect(change.json().error.message).toContain('Stage "review": model "missing"');

        const effortOnly = await app.inject({
          method: 'PUT',
          url: `/api/pipelines/${seeded.id}`,
          payload: { review: { effort: 'low' } },
        });
        expect(effortOnly.statusCode).toBe(200);

        const toGood = await app.inject({
          method: 'PUT',
          url: `/api/pipelines/${seeded.id}`,
          payload: { review: { harness: 'codex', model: 'good' } },
        });
        expect(toGood.statusCode).toBe(200);
      } finally {
        await app.close();
      }
    });
  });

  it('puts every seeded pipeline model in the catalog when a fresh daemon starts', async () => {
    dbManager.close();
    const daemon = createDaemonServer({ dbPath: path.join(directory, 'fresh.db'), port: 0 });
    try {
      await daemon.start();
      const db = daemon.db.getDatabase();
      const stages = db
        .prepare(
          `SELECT refine_harness AS h, refine_model AS m FROM pipelines
           UNION SELECT implement_harness, implement_model FROM pipelines
           UNION SELECT review_harness, review_model FROM pipelines
           UNION SELECT rework_harness, rework_model FROM pipelines`,
        )
        .all() as Array<{ h: string; m: string }>;
      expect(stages.length).toBeGreaterThan(0);
      const catalog = new HarnessModelStore(db);
      for (const { h, m } of stages) {
        expect(catalog.get(h, m), `${h}/${m}`).toMatchObject({ source: 'registered' });
      }
    } finally {
      await daemon.stop();
      dbManager = createDatabaseManager({ dbPath: ':memory:' });
    }
  });
});
