import type { Database as SqliteDatabase } from 'better-sqlite3';
import { sourceTimestampFresh, type ModelDiscoverySource } from '../types/modelUpdates.js';
export class ModelDiscoverySourceStore {
  constructor(private readonly db: SqliteDatabase) {}
  list(): ModelDiscoverySource[] {
    return (
      this.db.prepare('SELECT state_json FROM model_discovery_sources ORDER BY id').all() as Array<{
        state_json: string;
      }>
    ).map(({ state_json }) => {
      const source = JSON.parse(state_json) as ModelDiscoverySource;
      return {
        ...source,
        fresh:
          source.complete &&
          sourceTimestampFresh(source.lastSuccessfulAt) &&
          (source.upstreamFetchedAt === undefined ||
            sourceTimestampFresh(source.upstreamFetchedAt)),
      };
    });
  }
  record(input: Omit<ModelDiscoverySource, 'lastSuccessfulAt' | 'fresh' | 'newModelIds'>): void {
    const previous = this.list().find((entry) => entry.id === input.id);
    const modelIds = input.complete ? input.modelIds : (previous?.modelIds ?? []);
    const state: ModelDiscoverySource = {
      ...input,
      modelIds,
      ...(input.complete
        ? { lastSuccessfulAt: input.checkedAt }
        : previous?.lastSuccessfulAt
          ? { lastSuccessfulAt: previous.lastSuccessfulAt }
          : {}),
      newModelIds: input.complete ? modelIds.filter((id) => !previous?.modelIds.includes(id)) : [],
      fresh: input.complete,
    };
    this.db
      .prepare(
        'INSERT INTO model_discovery_sources(id,state_json) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET state_json=excluded.state_json',
      )
      .run(input.id, JSON.stringify(state));
  }
  attemptedAt(): string | undefined {
    return (
      this.db
        .prepare('SELECT value FROM app_config WHERE key=?')
        .get('model_catalog.last_attempt') as { value: string } | undefined
    )?.value;
  }
  attempt(): void {
    this.db
      .prepare(
        'INSERT INTO app_config(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
      )
      .run('model_catalog.last_attempt', new Date().toISOString());
  }
}
