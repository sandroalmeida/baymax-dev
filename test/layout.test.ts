import { describe, expect, it } from 'vitest';
import * as root from '../src/index.js';
import { SERVER_SUBSYSTEM, createDaemonServer } from '@server';
import { SUPERVISOR_SUBSYSTEM, createProcessSupervisor } from '@supervisor';
import { CATALOG_SUBSYSTEM } from '@catalog';
import { DB_SUBSYSTEM, createDatabaseManager } from '@db';
import type { DaemonConfig, TaskStatus } from '@types';

describe('Source directory layout & modular architecture', () => {
  it('exposes root daemon metadata and subsystem namespaces', () => {
    expect(root.VERSION).toBe('0.1.0');
    expect(root.DAEMON_NAME).toBe('baymax');
    expect(root.server).toBeDefined();
    expect(root.supervisor).toBeDefined();
    expect(root.catalog).toBeDefined();
    expect(root.db).toBeDefined();
  });

  it('resolves server subsystem exports via path alias', () => {
    expect(SERVER_SUBSYSTEM).toBe('server');
    const srv = createDaemonServer({ port: 4001 });
    expect(srv.config.port).toBe(4001);
    expect(srv.config.host).toBe('127.0.0.1');
    expect(srv.isRunning).toBe(false);
  });

  it('resolves supervisor subsystem exports via path alias', () => {
    expect(SUPERVISOR_SUBSYSTEM).toBe('supervisor');
    const sup = createProcessSupervisor({ workingDirectory: '/tmp' });
    expect(sup.options.workingDirectory).toBe('/tmp');
    expect(sup.getAdapter('claude')).toBeUndefined();
  });

  it('resolves catalog subsystem exports via path alias', () => {
    expect(CATALOG_SUBSYSTEM).toBe('catalog');
  });

  it('resolves db subsystem exports via path alias', () => {
    expect(DB_SUBSYSTEM).toBe('db');
    const config: DaemonConfig = {
      host: '127.0.0.1',
      port: 4000,
      dbPath: ':memory:',
    };
    const dbMgr = createDatabaseManager(config);
    expect(dbMgr.dbPath).toBe(':memory:');
    expect(dbMgr.isInitialized).toBe(false);
    dbMgr.initialize();
    expect(dbMgr.isInitialized).toBe(true);
    dbMgr.close();
    expect(dbMgr.isInitialized).toBe(false);
  });

  it('type-checks shared domain types', () => {
    const validStatuses: TaskStatus[] = [
      'Open',
      'Ready',
      'In progress',
      'In Review',
      'QA',
      'Done',
      'Needs clarification',
    ];
    expect(validStatuses).toHaveLength(7);
  });

  it('resolves wildcard subpath imports through aliases', async () => {
    const serverMod = await import('@server/index.js');
    expect(serverMod.SERVER_SUBSYSTEM).toBe('server');
    const dbMod = await import('@db/index.js');
    expect(dbMod.DB_SUBSYSTEM).toBe('db');
  });
});
