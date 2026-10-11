import type { Database as SqliteDatabase } from 'better-sqlite3';
import { HarnessModelStore } from './harnessModels.js';
import { claudeModelKey, claudeModelPrefix } from '../types/claudeConnection.js';
import {
  ClaudeConnectionRegistry,
  type ClaudeConnectionStatus,
} from '../supervisor/claudeConnections.js';
export interface ClaudeDiscovery {
  online: boolean;
  checkedAt: string;
  error?: string;
  modelIds: string[];
}
export class ClaudeConnectionStore {
  constructor(
    private readonly db: SqliteDatabase,
    readonly registry = new ClaudeConnectionRegistry(),
  ) {}
  list(): Array<
    ClaudeConnectionStatus & { discovery?: ClaudeDiscovery; lastSuccessfulAt?: string }
  > {
    return this.registry.statuses().map((profile) => {
      const row = this.db.prepare('SELECT * FROM claude_connections WHERE id=?').get(profile.id) as
        | { revision: string; discovery_json: string | null; last_successful_at: string | null }
        | undefined;
      let same = false;
      try {
        same = row?.revision === this.registry.revision(profile.id);
      } catch {
        /* Unavailable key is never current. */
      }
      return {
        ...profile,
        ...(same && row?.discovery_json
          ? { discovery: JSON.parse(row.discovery_json) as ClaudeDiscovery }
          : {}),
        ...(same && row?.last_successful_at ? { lastSuccessfulAt: row.last_successful_at } : {}),
      };
    });
  }
  async refresh(): Promise<Array<{ harness: string; error: string }>> {
    const errors: Array<{ harness: string; error: string }> = [];
    let profiles: ReturnType<ClaudeConnectionRegistry['profiles']>;
    try {
      profiles = this.registry.profiles();
    } catch {
      return [
        {
          harness: 'claude',
          error: 'Invalid local Claude connection configuration; repair profiles before discovery',
        },
      ];
    }
    for (const profile of profiles) {
      if (profile.billingMode !== 'api') continue;
      const checkedAt = new Date().toISOString();
      let revision: string | undefined;
      try {
        revision = this.registry.revision(profile.id);
        const result = await this.registry.listModels(profile.id);
        this.db.transaction(() => {
          this.db
            .prepare(
              `INSERT INTO claude_connections (id,revision,discovery_json,last_successful_at) VALUES (?,?,?,?)
            ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,discovery_json=excluded.discovery_json,last_successful_at=excluded.last_successful_at`,
            )
            .run(
              profile.id,
              result.revision,
              JSON.stringify({
                online: true,
                checkedAt: result.checkedAt,
                modelIds: result.models.map((m) => m.id),
              }),
              result.checkedAt,
            );
          new HarnessModelStore(this.db).recordDiscovery(
            'claude',
            result.models.map((model) => ({
              model: claudeModelKey(profile.id, String(model.id)),
              displayName: `${profile.name} · ${String(model.display_name ?? model.id)}`,
              ...(model.capabilities &&
              typeof model.capabilities === 'object' &&
              'effort' in model.capabilities &&
              typeof model.capabilities.effort === 'object' &&
              model.capabilities.effort
                ? {
                    efforts: ['low', 'medium', 'high', 'xhigh', 'max'].filter((level) => {
                      const entry = (model.capabilities as { effort: Record<string, unknown> })
                        .effort[level];
                      return (
                        entry &&
                        typeof entry === 'object' &&
                        (entry as { supported?: boolean }).supported === true
                      );
                    }),
                  }
                : {}),
              capabilities: {
                provider: 'anthropic',
                claudeRoute: {
                  connectionId: profile.id,
                  apiModel: String(model.id),
                  revision: result.revision,
                  ...(profile.workspaceId ? { workspaceId: profile.workspaceId } : {}),
                },
                ...(typeof model.line === 'string' ? { family: model.line } : {}),
                ...(typeof model.deprecated_at === 'string'
                  ? { deprecatedAt: model.deprecated_at }
                  : {}),
                ...(typeof model.retires_at === 'string' ? { retiresAt: model.retires_at } : {}),
                ...(typeof model.created_at === 'string' ? { releaseDate: model.created_at } : {}),
                ...(typeof model.lifecycle === 'string' ? { lifecycle: model.lifecycle } : {}),
                ...(typeof model.retired_at === 'string' ? { retiredAt: model.retired_at } : {}),
                ...(model.capabilities && typeof model.capabilities === 'object'
                  ? { nativeCapabilities: model.capabilities as Record<string, unknown> }
                  : {}),
                ...(typeof model.max_input_tokens === 'number'
                  ? { contextLimit: model.max_input_tokens }
                  : {}),
                ...(typeof model.max_tokens === 'number' ? { outputLimit: model.max_tokens } : {}),
              },
            })),
            true,
            claudeModelPrefix(profile.id),
          );
        })();
      } catch (e) {
        const error = (e as Error).message;
        errors.push({ harness: 'claude', error: `${profile.name}: ${error}` });
        let currentRevision: string | undefined;
        try {
          currentRevision = this.registry.revision(profile.id);
        } catch {
          /* Removed credentials cannot retain current evidence. */
        }
        if (revision && currentRevision === revision) {
          const old = this.list().find((p) => p.id === profile.id);
          this.db
            .prepare(
              `INSERT INTO claude_connections (id,revision,discovery_json) VALUES (?,?,?)
            ON CONFLICT(id) DO UPDATE SET revision=excluded.revision, discovery_json=excluded.discovery_json,
              last_successful_at=CASE WHEN revision=excluded.revision THEN last_successful_at ELSE NULL END`,
            )
            .run(
              profile.id,
              revision,
              JSON.stringify({
                online: false,
                checkedAt,
                error,
                modelIds: old?.discovery?.modelIds ?? [],
              }),
            );
        }
      }
    }
    return errors;
  }
}
