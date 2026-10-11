import { effectiveHomeLabEndpoint, homeLabEndpointsMatch } from './homeLabRoute.js';
export const MODEL_REFRESH_INTERVAL_MS = 15 * 60 * 1000;
export interface ModelDiscoverySource {
  id: string;
  harness: string;
  name: string;
  checkedAt: string;
  lastSuccessfulAt?: string;
  upstreamFetchedAt?: string;
  complete: boolean;
  fresh: boolean;
  error?: string;
  modelIds: string[];
  newModelIds: string[];
}

export function sourceTimestampFresh(value: string | undefined, now = Date.now()): boolean {
  const time = value ? Date.parse(value) : NaN;
  return Number.isFinite(time) && time <= now && now - time < MODEL_REFRESH_INTERVAL_MS;
}

export interface UpdateModel {
  model: string;
  displayName?: string;
  efforts?: string[];
  stale?: boolean;
  verifiedEffort?: string | null;
  verificationStatus?: string;
  capabilities?: {
    provider: string;
    family?: string;
    releaseDate?: string;
    lifecycle?: string;
    retiresAt?: string;
    deprecatedAt?: string;
    resolvedModel?: string;
    upgradeTarget?: string;
    toolCall?: boolean;
    nativeCapabilities?: Record<string, unknown>;
    hidden?: boolean;
    subscriptionBinding?: { revision: string; accountFingerprint: string };
    claudeRoute?: {
      connectionId: string;
      apiModel: string;
      revision: string;
      workspaceId?: string;
    };
    localRoute?: { serverId: string; endpointUrl: string; apiModel: string };
  };
}

function explicitlyLacksTools(capabilities: UpdateModel['capabilities']): boolean {
  const native = capabilities?.nativeCapabilities?.tool_call;
  return (
    capabilities?.toolCall === false ||
    native === false ||
    (native !== null &&
      typeof native === 'object' &&
      'supported' in native &&
      native.supported === false)
  );
}
export interface UpdateCatalog {
  harnesses: Array<{ harness: string; models: UpdateModel[]; efforts?: string[] }>;
  sources?: ModelDiscoverySource[];
}
export interface UpdateStage {
  harness: string;
  model: string;
  effort?: string;
  parameters?: Record<string, unknown>;
}
export interface ModelUpdateSuggestion {
  catalogHarness: string;
  catalogModel: string;
  currentModel: string;
  proposedModel: string;
  route: string;
  kind: 'upgrade' | 'replacement';
  reason: string;
  effort?: string;
  clearEffort?: boolean;
  blocked?: string;
  verified: boolean;
}

/** Version relations are deliberately limited to unambiguous native family grammars. */
function versionOf(model: string): { family: string; version: number[] } | undefined {
  const claude = /^claude-(opus|sonnet|haiku|fable)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(model);
  const gemini = /^gemini-(\d+)\.(\d+)-(flash|pro)(?:-(low|high))?$/.exec(model);
  if (claude)
    return { family: 'claude-' + claude[1], version: [Number(claude[2]), Number(claude[3] ?? 0)] };
  if (gemini)
    return {
      family: 'gemini-' + gemini[3] + '-' + (gemini[4] ?? ''),
      version: [Number(gemini[1]), Number(gemini[2])],
    };
  return undefined;
}
function newer(
  current: UpdateModel | undefined,
  currentId: string,
  candidate: UpdateModel,
): string | undefined {
  if (current?.capabilities?.upgradeTarget === candidate.model)
    return 'The source recommends this exact upgrade';
  const before = versionOf(current?.capabilities?.resolvedModel ?? currentId);
  const after = versionOf(
    candidate.capabilities?.resolvedModel ??
      candidate.capabilities?.claudeRoute?.apiModel ??
      candidate.model,
  );
  if (before && after && before.family === after.family) {
    if (
      after.version[0]! > before.version[0]! ||
      (after.version[0] === before.version[0] && after.version[1]! > before.version[1]!)
    )
      return 'A newer release in the same model family';
  }
  const caps = current?.capabilities;
  const next = candidate.capabilities;
  if (
    caps?.family &&
    caps.family === next?.family &&
    caps.releaseDate &&
    next?.releaseDate &&
    Date.parse(next.releaseDate) > Date.parse(caps.releaseDate)
  )
    return 'The source reports a later release in the same family';
  return undefined;
}

/** Route and setting comparisons never persist a pipeline or cross an authentication route. */
export function modelUpdateSuggestions(
  stage: UpdateStage,
  catalog: UpdateCatalog,
): ModelUpdateSuggestion[] {
  const harness = ['claude', 'claude-code'].includes(stage.harness.toLowerCase())
    ? 'claude'
    : stage.harness.toLowerCase();
  const connection = String(stage.parameters?.connection ?? 'subscription');
  const server = stage.parameters?.server ? String(stage.parameters.server) : undefined;
  const provider = harness === 'opencode' && !server ? stage.model.split('/')[0] : undefined;
  const local = Boolean(server && ['opencode', 'homelab'].includes(harness));
  const catalogHarness = local ? 'homelab' : harness;
  const route = local
    ? `homelab:${server}`
    : harness === 'claude'
      ? `claude:${encodeURIComponent(connection)}`
      : harness === 'opencode'
        ? `opencode:${provider}`
        : `${harness}:native`;
  const source = catalog.sources?.find((entry) => entry.id === route);
  if (
    !source?.complete ||
    !source.fresh ||
    !sourceTimestampFresh(source.lastSuccessfulAt) ||
    ((harness === 'codex' || source.upstreamFetchedAt !== undefined) &&
      !sourceTimestampFresh(source.upstreamFetchedAt))
  )
    return [];
  const rows = catalog.harnesses.find((entry) => entry.harness === catalogHarness)?.models ?? [];
  const inRoute = (entry: UpdateModel) =>
    local
      ? entry.capabilities?.localRoute?.serverId === server &&
        homeLabEndpointsMatch(
          effectiveHomeLabEndpoint(stage.parameters),
          entry.capabilities?.localRoute?.endpointUrl,
        )
      : harness === 'claude'
        ? connection === 'subscription'
          ? !entry.capabilities?.claudeRoute
          : entry.capabilities?.claudeRoute?.connectionId === connection
        : harness !== 'opencode' || entry.capabilities?.provider === provider;
  const idOf = (entry: UpdateModel) =>
    entry.capabilities?.claudeRoute?.apiModel ??
    entry.capabilities?.localRoute?.apiModel ??
    entry.model;
  const current = rows.find((entry) => inRoute(entry) && idOf(entry) === stage.model);
  const absentLocal = local && (!current || current.stale);
  const candidates = rows.filter(
    (entry) =>
      inRoute(entry) &&
      !entry.stale &&
      !entry.capabilities?.hidden &&
      !explicitlyLacksTools(entry.capabilities) &&
      entry.verificationStatus !== 'failed' &&
      !['retired', 'deprecated'].includes(entry.capabilities?.lifecycle ?? '') &&
      !(
        entry.capabilities?.deprecatedAt &&
        Date.parse(entry.capabilities.deprecatedAt) <= Date.now()
      ) &&
      !(entry.capabilities?.retiresAt && Date.parse(entry.capabilities.retiresAt) <= Date.now()) &&
      source.modelIds.includes(entry.model),
  );
  return candidates.flatMap((candidate) => {
    if (
      candidate.capabilities?.resolvedModel &&
      candidate.model !== candidate.capabilities.resolvedModel &&
      candidates.some((entry) => entry.model === candidate.capabilities?.resolvedModel)
    )
      return [];
    if (idOf(candidate) === stage.model) return [];
    const reason = absentLocal
      ? 'The saved model is absent from this server; select a replacement'
      : newer(current, stage.model, candidate);
    if (!reason) return [];
    const allowed =
      candidate.efforts ??
      catalog.harnesses.find((entry) => entry.harness === catalogHarness)?.efforts ??
      [];
    const effort =
      stage.effort && allowed.includes(stage.effort)
        ? stage.effort
        : stage.effort
          ? allowed[0]
          : undefined;
    const clearEffort = Boolean(stage.effort && !effort);
    const canClear =
      ['opencode', 'homelab'].includes(harness) ||
      (harness === 'claude' && connection !== 'subscription');
    return [
      {
        catalogHarness,
        catalogModel: candidate.model,
        currentModel: stage.model,
        proposedModel: idOf(candidate),
        route,
        kind: absentLocal ? ('replacement' as const) : ('upgrade' as const),
        reason,
        ...(effort ? { effort } : {}),
        ...(clearEffort ? { clearEffort: true } : {}),
        ...(clearEffort && !canClear
          ? {
              blocked:
                'The saved effort cannot be cleared on this harness; choose a model with supported efforts or create a new pipeline',
            }
          : {}),
        verified:
          candidate.verificationStatus === 'verified' &&
          (candidate.verifiedEffort ?? null) === (effort ?? null),
      },
    ];
  });
}
