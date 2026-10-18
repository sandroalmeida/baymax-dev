import type { Database as SqliteDatabase } from 'better-sqlite3';
import type { HomeLabServerHealth } from '../supervisor/types.js';
import { normalizeEndpointUrl } from '../supervisor/adapters/homelab.js';
import { HarnessModelStore } from './harnessModels.js';

export interface HomeLabServerRecord {
  id: string;
  name: string;
  url: string;
  /** Phases this server runs at once, across every run of the daemon. */
  maxConcurrentPhases: number;
  discovery?: HomeLabServerHealth;
  lastSuccessfulAt?: string;
}

/** The most phases a server may be set to run at once. */
export const MAX_CONCURRENT_PHASES_LIMIT = 16;

export const homeLabModelPrefix = (server: string) => `local:${encodeURIComponent(server)}:`;
export const homeLabModelKey = (server: string, model: string) =>
  `${homeLabModelPrefix(server)}${encodeURIComponent(model)}`;

/** Stable identities; a failed observation never erases a successful advertised list. */
export class HomeLabServerStore {
  constructor(private readonly db: SqliteDatabase) {}

  list(): HomeLabServerRecord[] {
    return (
      this.db.prepare('SELECT * FROM home_lab_servers ORDER BY id').all() as Array<{
        id: string;
        name: string;
        url: string;
        max_concurrent_phases: number;
        discovery: string | null;
        last_successful_at: string | null;
      }>
    ).map((row) => ({
      id: row.id,
      name: row.name,
      url: row.url,
      maxConcurrentPhases: row.max_concurrent_phases,
      ...(row.discovery ? { discovery: JSON.parse(row.discovery) as HomeLabServerHealth } : {}),
      ...(row.last_successful_at ? { lastSuccessfulAt: row.last_successful_at } : {}),
    }));
  }

  get(id: string): HomeLabServerRecord | undefined {
    return this.list().find((row) => row.id === id);
  }

  /** Creates or edits a server; `maxConcurrentPhases` left out keeps the stored value (1 when new). */
  save(
    id: string,
    name: string,
    url: string,
    create = false,
    maxConcurrentPhases?: number,
  ): HomeLabServerRecord {
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(id))
      throw new Error(
        'Server ID must use lowercase letters, numbers, dots, underscores or hyphens',
      );
    if (!name.trim()) throw new Error('Server name is required');
    if (
      maxConcurrentPhases !== undefined &&
      (!Number.isInteger(maxConcurrentPhases) ||
        maxConcurrentPhases < 1 ||
        maxConcurrentPhases > MAX_CONCURRENT_PHASES_LIMIT)
    )
      throw new Error(
        `Concurrent phases must be a whole number from 1 to ${MAX_CONCURRENT_PHASES_LIMIT}`,
      );
    const endpoint = normalizeEndpointUrl(url);
    const old = this.get(id);
    if (create && old) throw new Error('Server ID already exists');
    if (!create && !old) throw new Error('Server ID does not exist');
    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO home_lab_servers (id,name,url,max_concurrent_phases) VALUES (?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET name=excluded.name,url=excluded.url,
          max_concurrent_phases=excluded.max_concurrent_phases,
          discovery=CASE WHEN url<>excluded.url THEN NULL ELSE discovery END,
          last_successful_at=CASE WHEN url<>excluded.url THEN NULL ELSE last_successful_at END`,
        )
        .run(id, name.trim(), endpoint, maxConcurrentPhases ?? old?.maxConcurrentPhases ?? 1);
      if (old && old.url !== endpoint)
        this.db
          .prepare(
            `UPDATE harness_models SET stale=1,
        verification_status='unverified', verified_at=NULL, verified_effort=NULL, verification_error=NULL
        WHERE harness='homelab' AND substr(model,1,length(?))=?`,
          )
          .run(homeLabModelPrefix(id), homeLabModelPrefix(id));
    })();
    return this.get(id)!;
  }

  record(health: HomeLabServerHealth): void {
    const server = this.get(health.server);
    // An in-flight observation of an old endpoint cannot overwrite an edited server.
    if (!server || server.url !== health.url) return;
    const observation = {
      ...health,
      models: health.online ? health.models : (server.discovery?.models ?? []),
      ...(health.online
        ? { lastSuccessfulAt: health.checkedAt }
        : { lastSuccessfulAt: server.lastSuccessfulAt }),
    };
    this.db
      .prepare(
        `UPDATE home_lab_servers SET discovery=?,
      last_successful_at=CASE WHEN ? THEN ? ELSE last_successful_at END WHERE id=? AND url=?`,
      )
      .run(
        JSON.stringify(observation),
        Number(health.online),
        health.checkedAt,
        server.id,
        server.url,
      );
    if (!health.online) return;
    new HarnessModelStore(this.db).recordDiscovery(
      'homelab',
      health.models.map((model) => ({
        model: homeLabModelKey(server.id, model),
        displayName: `${server.name} · ${model.split('/').pop() || model}`,
        capabilities: {
          provider: server.id,
          localRoute: { serverId: server.id, endpointUrl: server.url, apiModel: model },
        },
      })),
      true,
      homeLabModelPrefix(server.id),
    );
  }

  health(): HomeLabServerHealth[] {
    return this.list().map((server) => ({
      server: server.id,
      name: server.name,
      url: server.url,
      online: false,
      latencyMs: 0,
      models: [],
      defaultModel: '',
      checkedAt: '',
      ...(!server.discovery ? { error: 'Not discovered yet' } : {}),
      ...server.discovery,
      lastSuccessfulAt: server.lastSuccessfulAt,
    }));
  }
}
