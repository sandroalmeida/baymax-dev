import type { Database as SqliteDatabase } from 'better-sqlite3';
import { RateCardStore } from '../rateCards.js';
import type { CreateRateCardInput, RateCardRecord } from '../types.js';

export const DEFAULT_RATE_CARD_SEEDS: CreateRateCardInput[] = [
  // Anthropic Claude Family
  {
    model: 'claude-3-7-sonnet-latest',
    provider: 'anthropic',
    displayName: 'Claude 3.7 Sonnet',
    inputRatePerMillion: 3.0,
    outputRatePerMillion: 15.0,
    cacheReadRatePerMillion: 0.3,
    cacheWriteRatePerMillion: 3.75,
    isHomelab: false,
  },
  {
    model: 'claude-3-5-sonnet-20241022',
    provider: 'anthropic',
    displayName: 'Claude 3.5 Sonnet',
    inputRatePerMillion: 3.0,
    outputRatePerMillion: 15.0,
    cacheReadRatePerMillion: 0.3,
    cacheWriteRatePerMillion: 3.75,
    isHomelab: false,
  },
  {
    model: 'claude-3-opus-latest',
    provider: 'anthropic',
    displayName: 'Claude 3 Opus',
    inputRatePerMillion: 15.0,
    outputRatePerMillion: 75.0,
    cacheReadRatePerMillion: 1.5,
    cacheWriteRatePerMillion: 18.75,
    isHomelab: false,
  },

  // OpenAI Codex & Frontier Models
  {
    model: 'gpt-5-codex',
    provider: 'openai',
    displayName: 'GPT-5 Codex',
    inputRatePerMillion: 2.5,
    outputRatePerMillion: 10.0,
    cacheReadRatePerMillion: 1.25,
    cacheWriteRatePerMillion: 2.5,
    isHomelab: false,
  },
  {
    model: 'gpt-4o',
    provider: 'openai',
    displayName: 'GPT-4o',
    inputRatePerMillion: 2.5,
    outputRatePerMillion: 10.0,
    cacheReadRatePerMillion: 1.25,
    cacheWriteRatePerMillion: 2.5,
    isHomelab: false,
  },
  {
    model: 'gpt-4o-mini',
    provider: 'openai',
    displayName: 'GPT-4o Mini',
    inputRatePerMillion: 0.15,
    outputRatePerMillion: 0.6,
    cacheReadRatePerMillion: 0.075,
    cacheWriteRatePerMillion: 0.15,
    isHomelab: false,
  },

  // DeepSeek High-Efficiency Models
  {
    model: 'deepseek-coder-v2',
    provider: 'deepseek',
    displayName: 'DeepSeek Coder V2',
    inputRatePerMillion: 0.14,
    outputRatePerMillion: 0.28,
    cacheReadRatePerMillion: 0.014,
    cacheWriteRatePerMillion: 0.14,
    isHomelab: false,
  },
  {
    model: 'deepseek-chat',
    provider: 'deepseek',
    displayName: 'DeepSeek V3',
    inputRatePerMillion: 0.14,
    outputRatePerMillion: 0.28,
    cacheReadRatePerMillion: 0.014,
    cacheWriteRatePerMillion: 0.14,
    isHomelab: false,
  },
  {
    model: 'deepseek-reasoner',
    provider: 'deepseek',
    displayName: 'DeepSeek R1',
    inputRatePerMillion: 0.55,
    outputRatePerMillion: 2.19,
    cacheReadRatePerMillion: 0.14,
    cacheWriteRatePerMillion: 0.55,
    isHomelab: false,
  },

  // Private Home-Lab Nodes ($0.00 Zero Cost)
  {
    model: 'gemma-4-26b',
    provider: 'homelab',
    displayName: 'Gemma 4 26B (Tailscale)',
    inputRatePerMillion: 0.0,
    outputRatePerMillion: 0.0,
    cacheReadRatePerMillion: 0.0,
    cacheWriteRatePerMillion: 0.0,
    isHomelab: true,
  },
  {
    model: 'qwen-3.8-27b',
    provider: 'homelab',
    displayName: 'Qwen 3.8 27B (Tailscale)',
    inputRatePerMillion: 0.0,
    outputRatePerMillion: 0.0,
    cacheReadRatePerMillion: 0.0,
    cacheWriteRatePerMillion: 0.0,
    isHomelab: true,
  },
];

export function seedDefaultRateCards(storeOrDb: RateCardStore | SqliteDatabase): RateCardRecord[] {
  const store = storeOrDb instanceof RateCardStore ? storeOrDb : new RateCardStore(storeOrDb);
  const results: RateCardRecord[] = [];
  const existingByModel = new Map(store.getAllRateCards().map((card) => [card.model, card]));

  for (const seed of DEFAULT_RATE_CARD_SEEDS) {
    results.push(existingByModel.get(seed.model) ?? store.upsertRateCard(seed));
  }

  return results;
}
