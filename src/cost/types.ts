import type { HarnessKind } from '../types/index.js';

export interface ParsedTokenUsage {
  harness: HarnessKind;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens?: number;
  totalTokens: number;
  isEstimated: boolean;
  rawSnippet?: string;
}

export interface TokenParserOptions {
  prompt?: string;
  charsPerToken?: number;
}

export interface TokenEstimationOptions {
  prompt?: string;
  charsPerToken?: number;
}
