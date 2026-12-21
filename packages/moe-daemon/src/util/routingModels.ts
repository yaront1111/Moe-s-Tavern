import type { ModelProvider, ProjectSettings, RoutingModel, TaskTier } from '../types/schema.js';

type Settings = Pick<ProjectSettings, 'routing'>;
export const TIERS: readonly TaskTier[] = ['light', 'standard', 'heavy'];
export const PROVIDERS: readonly ModelProvider[] = ['claude', 'codex'];
export const DEFAULT_MODELS: readonly RoutingModel[] = [
  { id: 'claude-opus-5-5', use: 'Default. Complex or open-ended work that needs sustained judgment.' },
  {
    id: 'claude-sonnet-5-5',
    use: 'Well-scoped everyday tasks and bug fixes; about half the cost of Opus 5.5.',
    tiers: ['light', 'standard'],
  },
  { id: 'claude-fable-5-2', use: 'Demanding reasoning and long-running tasks where Fable is available.' },
  { id: 'claude-haiku-5-5', use: 'Small, well-defined changes.', tiers: ['light'] },
  { id: 'gpt-6.3-astra', provider: 'codex', use: 'Complex coding, subtle bugs and cross-cutting changes.' },
  { id: 'gpt-6.2-astra', provider: 'codex', use: 'Complex multi-step work.' },
  { id: 'gpt-6.2-sol', provider: 'codex', use: 'Everyday coding and focused fixes.', tiers: ['light', 'standard'] },
  { id: 'gpt-6.1-terra', provider: 'codex', use: 'Visual reasoning and computer use.' },
  { id: 'gpt-6.1-sol', provider: 'codex', use: 'Earlier Sol for projects pinned to 6.1.', tiers: ['light', 'standard'] },
  { id: 'gpt-6-astra', provider: 'codex', use: 'Earlier Astra for projects pinned to 6.' },
  { id: 'gpt-6-sol', provider: 'codex', use: 'Earlier Sol for projects pinned to 6.', tiers: ['light', 'standard'] },
  { id: 'gpt-6-luna', provider: 'codex', use: 'Focused, high-volume tasks.', tiers: ['light'] },
  { id: 'gpt-5.6-luna', provider: 'codex', use: 'Earlier Luna for projects pinned to 5.6.', tiers: ['light'] },
];

export function isTier(value: unknown): value is TaskTier {
  return typeof value === 'string' && (TIERS as readonly string[]).includes(value);
}

// Only the built-in Codex catalog uses automatic size-based choices. Operator
// catalogs are already in preference order. QA retries always start at the top.
const CODEX_BY_TIER: Record<TaskTier, string> = {
  light: 'gpt-6-luna',
  standard: 'gpt-6.2-sol',
  heavy: 'gpt-6.3-astra',
};

function validId(id: unknown, provider: ModelProvider): id is string {
  // Match the model grammar accepted by both launchers.
  if (typeof id !== 'string' || !/^[A-Za-z0-9._:/@-]{1,128}$/.test(id)) return false;
  return provider === 'claude' ? !/^(gpt-|codex-)/i.test(id) : !/^(claude-|(?:opus|sonnet|haiku|fable)$)/i.test(id);
}

function providerCatalog(settings: Settings | undefined, provider: ModelProvider) {
  const raw = settings?.routing?.models;
  const models: RoutingModel[] = [];
  for (const entry of Array.isArray(raw) ? raw : []) {
    if (!entry || (entry.provider ?? 'claude') !== provider || typeof entry.id !== 'string') continue;
    const id = entry.id.trim();
    if (!validId(id, provider) || models.some(m => m.id === id)) continue;
    const tiers = Array.isArray(entry.tiers) ? entry.tiers.filter(isTier) : [];
    models.push({
      id,
      ...(provider === 'codex' ? { provider } : {}),
      ...(typeof entry.use === 'string' && entry.use.trim() ? { use: entry.use.trim() } : {}),
      ...(tiers.length > 0 ? { tiers } : {}),
    });
  }
  const builtins = DEFAULT_MODELS.filter(m => (m.provider ?? 'claude') === provider);
  const custom = models.length > 0;
  if (!custom) models.push(...builtins.map(m => ({ ...m })));
  // Fill gaps in a partial catalog without ever sending a light-only entry to heavy work.
  for (const tier of TIERS) {
    if (models.some(m => !m.tiers || m.tiers.includes(tier))) continue;
    const fallback = builtins.find(m => (!m.tiers || m.tiers.includes(tier)) && !models.some(row => row.id === m.id));
    // If every possible fallback was explicitly restricted the provider
    // configuration is inconsistent. Treat it as invalid, like a malformed list.
    if (!fallback) return { models: builtins.map(m => ({ ...m })), custom: false };
    const uncovered = TIERS.filter(t => (!fallback.tiers || fallback.tiers.includes(t)) &&
      !models.some(m => !m.tiers || m.tiers.includes(t)));
    models.push({ ...fallback, tiers: uncovered });
  }
  // Older projects can pin a private Claude model per tier without a catalog.
  // Keep that setting visible to the planner without relaxing known restrictions.
  if (provider === 'claude') {
    const pins = new Map<string, TaskTier[]>();
    for (const tier of TIERS) {
      const value = settings?.routing?.[tier]?.model;
      const id = typeof value === 'string' ? value.trim() : '';
      if (!validId(id, provider) || models.some(m => m.id === id) || builtins.some(m => m.id === id)) continue;
      if (Array.isArray(raw) && raw.some(m => m?.provider === 'codex' && m.id === id)) continue;
      pins.set(id, [...(pins.get(id) ?? []), tier]);
    }
    for (const [id, tiers] of pins) models.push({ id, tiers });
  }
  return { models, custom };
}

export function modelCatalog(settings?: Settings, provider?: ModelProvider): RoutingModel[] {
  return (provider ? [provider] : PROVIDERS).flatMap(p => providerCatalog(settings, p).models);
}

export function modelsForTier(tier: TaskTier, settings?: Settings, provider: ModelProvider = 'claude'): string[] {
  return modelCatalog(settings, provider).filter(m => !m.tiers || m.tiers.includes(tier)).map(m => m.id);
}

export function defaultModel(settings?: Settings, provider: ModelProvider = 'claude', tier?: TaskTier): string {
  return tier ? modelsForTier(tier, settings, provider)[0] : modelCatalog(settings, provider)[0].id;
}

/** Planner preview, worker launch and QA use the same precedence and allowlist. */
export function launchModel(
  provider: ModelProvider, tier: TaskTier, settings?: Settings, pick?: string, qa = false,
): string {
  const { models, custom } = providerCatalog(settings, provider);
  const allowed = models.filter(m => !m.tiers || m.tiers.includes(tier)).map(m => m.id);
  const field = provider === 'codex' ? 'codexModel' : 'model';
  for (const candidate of [
    qa ? settings?.routing?.qa?.[field] : undefined,
    pick,
    settings?.routing?.[tier]?.[field],
    provider === 'codex' && !custom ? CODEX_BY_TIER[tier] : undefined,
  ]) {
    if (typeof candidate === 'string' && allowed.includes(candidate.trim())) return candidate.trim();
  }
  return allowed[0];
}
