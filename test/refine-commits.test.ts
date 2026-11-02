import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDatabaseManager } from '../src/db/connection.js';
import { DrainCoordinator } from '../src/orchestrator/drainCoordinator.js';
import { HaltSupervisor } from '../src/orchestrator/haltSupervisor.js';
import { TerminalMultiplexer } from '../src/server/ws/terminal.js';

const REPORT = 'docs/tasks/m15/task-one.html';
const CATALOG = 'docs/tasks/m15/index.html';
const HUB = 'docs/tasks/index.html';

describe('which commits count as a refine publishing its report', () => {
  let root: string;
  let dbDirectory: string;
  let db: ReturnType<typeof createDatabaseManager>;

  const git = (...args: string[]) =>
    execFileSync('git', ['-C', root, ...args], {
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      },
    }).trim();
  const head = () => git('rev-parse', 'HEAD');
  const commit = async (...files: string[]) => {
    for (const file of files) {
      await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await fs.appendFile(path.join(root, file), `changed ${Math.random()}\n`);
    }
    git('add', '-A');
    git('commit', '-q', '-m', 'docs: refine');
    return head();
  };
  const refineCommits = (from: string, to: string) => {
    const coordinator = new DrainCoordinator({
      db,
      multiplexer: new TerminalMultiplexer(),
      haltSupervisor: new HaltSupervisor({ multiplexer: new TerminalMultiplexer() }),
    }) as unknown as {
      refineCommits(
        repositoryPath: string,
        taskFilePath: string,
        from: string,
        to: string,
      ): Promise<string[] | null>;
    };
    return coordinator.refineCommits(root, path.join(root, REPORT), from, to);
  };

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-refine-commits-')));
    dbDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-refine-db-'));
    db = createDatabaseManager({ dbPath: path.join(dbDirectory, 'baymax.db') });
    git('init', '-q', '-b', 'main');
    await commit(REPORT, CATALOG, HUB, 'src/code.ts', 'docs/tasks/m15/task-two.html');
  });

  afterEach(async () => {
    db.close();
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(dbDirectory, { recursive: true, force: true });
  });

  it('takes one commit per file on the report, its catalog and the hub, oldest first', async () => {
    const from = head();
    const first = await commit(REPORT);
    const second = await commit(CATALOG);
    const third = await commit(HUB);
    expect(await refineCommits(from, third)).toEqual([first, second, third]);
  });

  it('takes one commit that holds all of them', async () => {
    const from = head();
    const only = await commit(REPORT, CATALOG, HUB);
    expect(await refineCommits(from, only)).toEqual([only]);
  });

  it.each([
    ['a source file', 'src/code.ts'],
    ['another report', 'docs/tasks/m15/task-two.html'],
    ['a stylesheet beside the report', 'docs/tasks/m15/theme.css'],
    ['an index outside the catalog', 'docs/index.html'],
  ])('refuses a commit that also changes %s', async (_name, file) => {
    const from = head();
    expect(await refineCommits(from, await commit(REPORT, file))).toBeNull();
  });

  it('refuses when any one commit of several goes outside', async () => {
    const from = head();
    await commit(REPORT);
    await commit('src/code.ts');
    expect(await refineCommits(from, await commit(CATALOG))).toBeNull();
  });

  it('refuses a commit that changed outside and was undone by the next', async () => {
    const from = head();
    const added = await commit('src/added.ts');
    git('revert', '--no-edit', added);
    expect(await refineCommits(from, head())).toBeNull();
  });

  it('refuses an empty commit', async () => {
    const from = head();
    git('commit', '-q', '--allow-empty', '-m', 'nothing');
    expect(await refineCommits(from, head())).toBeNull();
  });

  it('refuses a merge', async () => {
    const from = head();
    git('switch', '-q', '-c', 'side');
    await commit(CATALOG);
    git('switch', '-q', 'main');
    await commit(REPORT);
    git('merge', '-q', '--no-ff', '--no-edit', 'side');
    expect(await refineCommits(from, head())).toBeNull();
  });

  it('refuses a HEAD that moved back, or onto rewritten history', async () => {
    const start = head();
    const later = await commit(REPORT);
    expect(await refineCommits(later, start)).toBeNull();
    git('reset', '-q', '--hard', start);
    const rewritten = await commit(CATALOG);
    expect(await refineCommits(later, rewritten)).toBeNull();
  });
});
