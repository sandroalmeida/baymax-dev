import type { HarnessKind } from '../types/index.js';
import type { HarnessUsage } from '../supervisor/events.js';
import type { ParsedTokenUsage, TokenEstimationOptions, TokenParserOptions } from './types.js';

/**
 * Strips ANSI escape sequences (colors, cursor movements, styling) from strings.
 */
export function stripAnsi(str: string): string {
  if (!str) return '';
  // eslint-disable-next-line no-control-regex
  return str.replace(/\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g, '');
}

/**
 * Safely parses a string into a non-negative integer.
 */
function parseTokenCount(value: string | undefined): number {
  if (!value) return 0;
  const cleaned = value.replace(/,/g, '').trim();
  const num = Number(cleaned);
  return Number.isFinite(num) && num > 0 ? Math.round(num) : 0;
}

/**
 * Heuristic fallback estimator when stdout lacks explicit token telemetry.
 */
export function estimateTokensFromText(
  text: string,
  options?: TokenEstimationOptions,
): { inputTokens: number; outputTokens: number; totalTokens: number } {
  const charsPerToken =
    options?.charsPerToken && options.charsPerToken > 0 ? options.charsPerToken : 4;
  const prompt = options?.prompt ?? '';
  const cleanedText = stripAnsi(text).trim();

  let inputTokens = 0;
  let outputTokens = 0;

  if (prompt.length > 0) {
    inputTokens = Math.max(1, Math.ceil(prompt.length / charsPerToken));
    outputTokens = cleanedText.length > 0 ? Math.ceil(cleanedText.length / charsPerToken) : 0;
  } else if (cleanedText.length > 0) {
    // If no prompt provided, split text heuristically (approx 30% prompt echo, 70% output)
    inputTokens = Math.max(1, Math.ceil((cleanedText.length * 0.3) / charsPerToken));
    outputTokens = Math.max(1, Math.ceil((cleanedText.length * 0.7) / charsPerToken));
  }

  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
  };
}

/**
 * Extracts Claude Code CLI token usage patterns.
 */
function parseClaudeUsage(cleaned: string): Partial<ParsedTokenUsage> | null {
  // Pattern 1: Cumulative summary line e.g.:
  // Total tokens: 15,234 (input: 12,000, output: 3,234)
  // or with cache: Total tokens: 15,234 (input: 12,000, output: 3,234, cache read: 4,000, cache write: 1,500)
  const summaryMatches = [
    ...cleaned.matchAll(
      /Total tokens:\s*([\d,]+)\s*\(\s*input:\s*([\d,]+),\s*output:\s*([\d,]+)(?:,\s*cache read:\s*([\d,]+))?(?:,\s*cache write:\s*([\d,]+))?\s*\)/gi,
    ),
  ];
  if (summaryMatches.length > 0) {
    const last = summaryMatches[summaryMatches.length - 1];
    const totalTokens = parseTokenCount(last[1]);
    const inputTokens = parseTokenCount(last[2]);
    const outputTokens = parseTokenCount(last[3]);
    const cacheReadTokens = parseTokenCount(last[4]);
    const cacheWriteTokens = parseTokenCount(last[5]);
    return {
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      totalTokens: totalTokens || inputTokens + outputTokens,
      rawSnippet: last[0],
    };
  }

  // Pattern 2: Inline tokens used line e.g.:
  // Tokens used: 12,000 input, 3,234 output (4,000 cache read, 1,500 cache creation)
  const inlineMatches = [
    ...cleaned.matchAll(
      /Tokens(?: used)?:\s*([\d,]+)\s*input,\s*([\d,]+)\s*output(?:\s*\((?:([\d,]+)\s*cache read)?(?:[,\s]*([\d,]+)\s*cache (?:write|creation))?\))?/gi,
    ),
  ];
  if (inlineMatches.length > 0) {
    const last = inlineMatches[inlineMatches.length - 1];
    const inputTokens = parseTokenCount(last[1]);
    const outputTokens = parseTokenCount(last[2]);
    const cacheReadTokens = parseTokenCount(last[3]);
    const cacheWriteTokens = parseTokenCount(last[4]);
    return {
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      totalTokens: inputTokens + outputTokens,
      rawSnippet: last[0],
    };
  }

  // Pattern 3: Key-value lines e.g.:
  // Input tokens: 12,000
  // Output tokens: 3,234
  // Cache read tokens: 4,000
  // Cache write tokens: 1,500
  const inputMatch = [...cleaned.matchAll(/(?:Input|Prompt) tokens?:\s*([\d,]+)/gi)].pop();
  const outputMatch = [...cleaned.matchAll(/(?:Output|Completion) tokens?:\s*([\d,]+)/gi)].pop();
  const cacheReadMatch = [...cleaned.matchAll(/Cache read(?: tokens?)?:\s*([\d,]+)/gi)].pop();
  const cacheWriteMatch = [
    ...cleaned.matchAll(/Cache (?:write|creation)(?: tokens?)?:\s*([\d,]+)/gi),
  ].pop();
  const totalMatch = [...cleaned.matchAll(/Total tokens?:\s*([\d,]+)/gi)].pop();

  if (inputMatch || outputMatch) {
    const inputTokens = parseTokenCount(inputMatch?.[1]);
    const outputTokens = parseTokenCount(outputMatch?.[1]);
    const cacheReadTokens = parseTokenCount(cacheReadMatch?.[1]);
    const cacheWriteTokens = parseTokenCount(cacheWriteMatch?.[1]);
    const parsedTotal = parseTokenCount(totalMatch?.[1]);
    return {
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      totalTokens: parsedTotal || inputTokens + outputTokens,
      rawSnippet: [inputMatch?.[0], outputMatch?.[0]].filter(Boolean).join('; '),
    };
  }

  return null;
}

/**
 * Extracts Codex CLI token usage patterns.
 */
function parseCodexUsage(cleaned: string): Partial<ParsedTokenUsage> | null {
  // Pattern 1: Exec command output summary e.g.:
  // tokens used: 8420 input, 1250 output, 300 reasoning
  const usedMatches = [
    ...cleaned.matchAll(
      /tokens used:\s*([\d,]+)\s*input,\s*([\d,]+)\s*output(?:,\s*([\d,]+)\s*reasoning)?/gi,
    ),
  ];
  if (usedMatches.length > 0) {
    const last = usedMatches[usedMatches.length - 1];
    const inputTokens = parseTokenCount(last[1]);
    const outputTokens = parseTokenCount(last[2]);
    const reasoningTokens = parseTokenCount(last[3]);
    return {
      inputTokens,
      outputTokens,
      reasoningTokens,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: inputTokens + outputTokens,
      rawSnippet: last[0],
    };
  }

  // Pattern 2: Token usage block e.g.:
  // Token usage:
  //   Input tokens: 8,420
  //   Output tokens: 1,250
  //   Reasoning tokens: 300
  const inputMatch = [...cleaned.matchAll(/Input tokens?:\s*([\d,]+)/gi)].pop();
  const outputMatch = [...cleaned.matchAll(/Output tokens?:\s*([\d,]+)/gi)].pop();
  const reasoningMatch = [...cleaned.matchAll(/Reasoning tokens?:\s*([\d,]+)/gi)].pop();
  const totalMatch = [...cleaned.matchAll(/Total tokens?:\s*([\d,]+)/gi)].pop();

  if (inputMatch || outputMatch) {
    const inputTokens = parseTokenCount(inputMatch?.[1]);
    const outputTokens = parseTokenCount(outputMatch?.[1]);
    const reasoningTokens = parseTokenCount(reasoningMatch?.[1]);
    const parsedTotal = parseTokenCount(totalMatch?.[1]);
    return {
      inputTokens,
      outputTokens,
      reasoningTokens,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: parsedTotal || inputTokens + outputTokens,
      rawSnippet: [inputMatch?.[0], outputMatch?.[0]].filter(Boolean).join('; '),
    };
  }

  // Pattern 3: JSON response block
  const jsonUsage = extractJsonUsage(cleaned);
  if (jsonUsage) {
    return jsonUsage;
  }

  return null;
}

/**
 * Extracts OpenCode CLI token usage patterns.
 */
function parseOpenCodeUsage(cleaned: string): Partial<ParsedTokenUsage> | null {
  // Pattern 1: JSON usage object
  const jsonUsage = extractJsonUsage(cleaned);
  if (jsonUsage) {
    return jsonUsage;
  }

  // Pattern 2: Line-based tokens line e.g.:
  // Tokens: prompt 5,120, completion 840, total 5,960
  const summaryMatches = [
    ...cleaned.matchAll(
      /Tokens:\s*prompt\s*([\d,]+),\s*completion\s*([\d,]+)(?:,\s*total\s*([\d,]+))?/gi,
    ),
  ];
  if (summaryMatches.length > 0) {
    const last = summaryMatches[summaryMatches.length - 1];
    const inputTokens = parseTokenCount(last[1]);
    const outputTokens = parseTokenCount(last[2]);
    const totalTokens = parseTokenCount(last[3]);
    return {
      inputTokens,
      outputTokens,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: totalTokens || inputTokens + outputTokens,
      rawSnippet: last[0],
    };
  }

  // Pattern 3: Prompt tokens: 5120 / Completion tokens: 840
  const promptMatch = [...cleaned.matchAll(/(?:prompt_tokens|prompt tokens?):\s*([\d,]+)/gi)].pop();
  const completionMatch = [
    ...cleaned.matchAll(/(?:completion_tokens|completion tokens?):\s*([\d,]+)/gi),
  ].pop();
  const totalMatch = [...cleaned.matchAll(/(?:total_tokens|total tokens?):\s*([\d,]+)/gi)].pop();

  if (promptMatch || completionMatch) {
    const inputTokens = parseTokenCount(promptMatch?.[1]);
    const outputTokens = parseTokenCount(completionMatch?.[1]);
    const parsedTotal = parseTokenCount(totalMatch?.[1]);
    return {
      inputTokens,
      outputTokens,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: parsedTotal || inputTokens + outputTokens,
      rawSnippet: [promptMatch?.[0], completionMatch?.[0]].filter(Boolean).join('; '),
    };
  }

  return null;
}

/**
 * Extracts JSON usage block e.g.:
 * {"prompt_tokens": 5120, "completion_tokens": 840, "total_tokens": 5960}
 */
function extractJsonUsage(text: string): Partial<ParsedTokenUsage> | null {
  const promptMatch = [...text.matchAll(/"?prompt_tokens"?\s*:\s*([\d,]+)/gi)].pop();
  const completionMatch = [...text.matchAll(/"?completion_tokens"?\s*:\s*([\d,]+)/gi)].pop();
  const totalMatch = [...text.matchAll(/"?total_tokens"?\s*:\s*([\d,]+)/gi)].pop();
  const reasoningMatch = [...text.matchAll(/"?reasoning_tokens"?\s*:\s*([\d,]+)/gi)].pop();
  const cacheReadMatch = [
    ...text.matchAll(/"?(?:cached_tokens|cache_read_input_tokens)"?\s*:\s*([\d,]+)/gi),
  ].pop();

  if (promptMatch && completionMatch) {
    const inputTokens = parseTokenCount(promptMatch[1]);
    const outputTokens = parseTokenCount(completionMatch[1]);
    const totalTokens = parseTokenCount(totalMatch?.[1]);
    const reasoningTokens = reasoningMatch ? parseTokenCount(reasoningMatch[1]) : undefined;
    const cacheReadTokens = parseTokenCount(cacheReadMatch?.[1]);

    return {
      inputTokens,
      outputTokens,
      reasoningTokens,
      cacheReadTokens,
      cacheWriteTokens: 0,
      totalTokens: totalTokens || inputTokens + outputTokens,
      rawSnippet: [promptMatch[0], completionMatch[0]].join(', '),
    };
  }
  return null;
}

function extractByHarness(cleaned: string, harness: HarnessKind): Partial<ParsedTokenUsage> | null {
  switch (harness) {
    case 'claude':
      return parseClaudeUsage(cleaned);
    case 'codex':
      return parseCodexUsage(cleaned);
    case 'opencode':
      return parseOpenCodeUsage(cleaned);
    case 'agy':
    default:
      return parseClaudeUsage(cleaned) || parseCodexUsage(cleaned) || parseOpenCodeUsage(cleaned);
  }
}

/**
 * The token counts a CLI reported in its own usage event. They are what the CLI said, so the
 * result is never an estimate.
 */
export function tokenUsageFromEvents(usage: HarnessUsage, harness: HarnessKind): ParsedTokenUsage {
  return {
    harness,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheReadTokens: usage.cachedInputTokens,
    cacheWriteTokens: usage.cacheWriteTokens,
    reasoningTokens: usage.reasoningTokens,
    // As the text parser counts it: uncached input plus output; cache tokens are held apart.
    totalTokens: usage.inputTokens + usage.outputTokens,
    isEstimated: false,
  };
}

/**
 * An estimate from the character count alone, flagged as one. For a CLI run in event mode that
 * reported no usage: its output holds tool results, so a usage-looking line in it is never the
 * CLI's own report and must not be read as one.
 */
export function estimateTokenUsage(
  stdout: string,
  harness: HarnessKind,
  options?: TokenParserOptions,
): ParsedTokenUsage {
  const estimation = estimateTokensFromText(stripAnsi(stdout ?? ''), options);
  return {
    harness,
    inputTokens: estimation.inputTokens,
    outputTokens: estimation.outputTokens,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: estimation.totalTokens,
    isEstimated: true,
  };
}

/**
 * Parses raw stdout from any supported CLI harness to extract token usage metrics.
 * If no recognizable patterns exist, applies heuristic fallback estimation.
 */
export function parseTokenUsage(
  stdout: string,
  harness: HarnessKind,
  options?: TokenParserOptions,
): ParsedTokenUsage {
  const cleaned = stripAnsi(stdout ?? '');
  const extracted = extractByHarness(cleaned, harness);

  if (extracted && (extracted.inputTokens! > 0 || extracted.outputTokens! > 0)) {
    const inputTokens = Math.max(0, extracted.inputTokens ?? 0);
    const outputTokens = Math.max(0, extracted.outputTokens ?? 0);
    const cacheReadTokens = Math.max(0, extracted.cacheReadTokens ?? 0);
    const cacheWriteTokens = Math.max(0, extracted.cacheWriteTokens ?? 0);
    const totalTokens = extracted.totalTokens ?? inputTokens + outputTokens;

    return {
      harness,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      reasoningTokens: extracted.reasoningTokens,
      totalTokens,
      isEstimated: false,
      rawSnippet: extracted.rawSnippet,
    };
  }

  // Fallback heuristic estimation
  const estimation = estimateTokensFromText(cleaned, options);
  return {
    harness,
    inputTokens: estimation.inputTokens,
    outputTokens: estimation.outputTokens,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: estimation.totalTokens,
    isEstimated: true,
  };
}
