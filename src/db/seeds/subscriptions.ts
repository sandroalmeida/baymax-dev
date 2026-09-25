import type { Database as SqliteDatabase } from 'better-sqlite3';
import { SubscriptionStore } from '../subscriptions.js';
import type { CreateDeveloperSubscriptionInput, DeveloperSubscriptionRecord } from '../types.js';

export const DEFAULT_SUBSCRIPTION_SEEDS: CreateDeveloperSubscriptionInput[] = [
  {
    id: 'claude-pro',
    name: 'Claude Pro',
    monthlyFeeCents: 2000,
    currency: 'USD',
    harnesses: ['claude-code'],
    renewalDay: 1,
    isActive: true,
  },
  {
    id: 'chatgpt-plus',
    name: 'ChatGPT Plus',
    monthlyFeeCents: 2000,
    currency: 'USD',
    harnesses: ['codex'],
    renewalDay: 1,
    isActive: true,
  },
  {
    id: 'github-copilot',
    name: 'GitHub Copilot',
    monthlyFeeCents: 1000,
    currency: 'USD',
    harnesses: ['opencode'],
    renewalDay: 1,
    isActive: true,
  },
];

export function seedDefaultSubscriptions(
  storeOrDb: SubscriptionStore | SqliteDatabase,
): DeveloperSubscriptionRecord[] {
  const store =
    storeOrDb instanceof SubscriptionStore ? storeOrDb : new SubscriptionStore(storeOrDb);
  const results: DeveloperSubscriptionRecord[] = [];

  for (const seed of DEFAULT_SUBSCRIPTION_SEEDS) {
    results.push(store.getById(seed.id) ?? store.create(seed));
  }

  return results;
}
