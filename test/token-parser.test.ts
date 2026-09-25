import { describe, expect, it } from 'vitest';
import { estimateTokensFromText, parseTokenUsage, stripAnsi } from '../src/cost/tokenParser.js';

describe('Token Parser & Cost Accounting (#M5.2·2)', () => {
  describe('stripAnsi', () => {
    it('strips ANSI color, style, and cursor sequences cleanly', () => {
      const input = '\x1B[1m\x1B[32mSuccess!\x1B[39m\x1B[22m Total tokens: \x1B[36m1,250\x1B[39m';
      expect(stripAnsi(input)).toBe('Success! Total tokens: 1,250');
    });

    it('returns empty string on null, undefined, or empty string', () => {
      expect(stripAnsi('')).toBe('');
      // @ts-expect-error test null safety
      expect(stripAnsi(null)).toBe('');
    });
  });

  describe('Claude Code CLI parsing', () => {
    it('parses cumulative summary format without cache', () => {
      const stdout = `
        Agent completed task successfully.
        Files changed: 3
        Total tokens: 15,234 (input: 12,000, output: 3,234)
      `;
      const result = parseTokenUsage(stdout, 'claude');
      expect(result.harness).toBe('claude');
      expect(result.inputTokens).toBe(12000);
      expect(result.outputTokens).toBe(3234);
      expect(result.cacheReadTokens).toBe(0);
      expect(result.cacheWriteTokens).toBe(0);
      expect(result.totalTokens).toBe(15234);
      expect(result.isEstimated).toBe(false);
      expect(result.rawSnippet).toContain('Total tokens: 15,234');
    });

    it('parses cumulative summary format with cache read and cache write', () => {
      const stdout = `
        Execution finished.
        Total tokens: 21,734 (input: 12,000, output: 3,234, cache read: 5,000, cache write: 1,500)
      `;
      const result = parseTokenUsage(stdout, 'claude');
      expect(result.inputTokens).toBe(12000);
      expect(result.outputTokens).toBe(3234);
      expect(result.cacheReadTokens).toBe(5000);
      expect(result.cacheWriteTokens).toBe(1500);
      expect(result.totalTokens).toBe(21734);
      expect(result.isEstimated).toBe(false);
    });

    it('parses inline tokens used line with cache parentheses', () => {
      const stdout = `
        \x1b[32m✔ Done\x1b[0m
        Tokens used: 9,500 input, 1,420 output (3,000 cache read, 800 cache creation)
      `;
      const result = parseTokenUsage(stdout, 'claude');
      expect(result.inputTokens).toBe(9500);
      expect(result.outputTokens).toBe(1420);
      expect(result.cacheReadTokens).toBe(3000);
      expect(result.cacheWriteTokens).toBe(800);
      expect(result.totalTokens).toBe(10920);
      expect(result.isEstimated).toBe(false);
    });

    it('parses key-value token lines', () => {
      const stdout = `
        --- Run Telemetry ---
        Input tokens: 14,200
        Output tokens: 2,150
        Cache read tokens: 6,000
        Cache write tokens: 1,200
        Total tokens: 16,350
      `;
      const result = parseTokenUsage(stdout, 'claude');
      expect(result.inputTokens).toBe(14200);
      expect(result.outputTokens).toBe(2150);
      expect(result.cacheReadTokens).toBe(6000);
      expect(result.cacheWriteTokens).toBe(1200);
      expect(result.totalTokens).toBe(16350);
      expect(result.isEstimated).toBe(false);
    });

    it('takes the last summary report when multiple appear in stdout', () => {
      const stdout = `
        Tool call step 1: Total tokens: 1,000 (input: 800, output: 200)
        Tool call step 2: Total tokens: 3,500 (input: 2,800, output: 700)
        Final execution: Total tokens: 10,000 (input: 8,000, output: 2,000)
      `;
      const result = parseTokenUsage(stdout, 'claude');
      expect(result.inputTokens).toBe(8000);
      expect(result.outputTokens).toBe(2000);
      expect(result.totalTokens).toBe(10000);
    });
  });

  describe('Codex CLI parsing', () => {
    it('parses tokens used exec format with reasoning tokens', () => {
      const stdout = `
        Codex exec finished successfully.
        tokens used: 8420 input, 1250 output, 300 reasoning
      `;
      const result = parseTokenUsage(stdout, 'codex');
      expect(result.harness).toBe('codex');
      expect(result.inputTokens).toBe(8420);
      expect(result.outputTokens).toBe(1250);
      expect(result.reasoningTokens).toBe(300);
      expect(result.totalTokens).toBe(9670);
      expect(result.isEstimated).toBe(false);
    });

    it('parses structured Token usage block', () => {
      const stdout = `
        Token usage:
          Input tokens: 15,400
          Output tokens: 3,600
          Reasoning tokens: 900
          Total tokens: 19,000
      `;
      const result = parseTokenUsage(stdout, 'codex');
      expect(result.inputTokens).toBe(15400);
      expect(result.outputTokens).toBe(3600);
      expect(result.reasoningTokens).toBe(900);
      expect(result.totalTokens).toBe(19000);
      expect(result.isEstimated).toBe(false);
    });

    it('parses JSON API usage response from Codex stream', () => {
      const stdout = `
        Some stream chunk...
        {
          "id": "chatcmpl-123",
          "usage": {
            "prompt_tokens": 4200,
            "completion_tokens": 1100,
            "total_tokens": 5300,
            "completion_tokens_details": {
              "reasoning_tokens": 250
            }
          }
        }
      `;
      const result = parseTokenUsage(stdout, 'codex');
      expect(result.inputTokens).toBe(4200);
      expect(result.outputTokens).toBe(1100);
      expect(result.reasoningTokens).toBe(250);
      expect(result.totalTokens).toBe(5300);
      expect(result.isEstimated).toBe(false);
    });
  });

  describe('OpenCode CLI parsing', () => {
    it('parses JSON usage block', () => {
      const stdout = `
        Dispatching request to http://llm-server:8080/v1...
        Response complete:
        {"prompt_tokens": 5120, "completion_tokens": 840, "total_tokens": 5960}
      `;
      const result = parseTokenUsage(stdout, 'opencode');
      expect(result.harness).toBe('opencode');
      expect(result.inputTokens).toBe(5120);
      expect(result.outputTokens).toBe(840);
      expect(result.totalTokens).toBe(5960);
      expect(result.isEstimated).toBe(false);
    });

    it('parses line-based summary format', () => {
      const stdout = `
        OpenCode run finished.
        Tokens: prompt 6,200, completion 950, total 7,150
      `;
      const result = parseTokenUsage(stdout, 'opencode');
      expect(result.inputTokens).toBe(6200);
      expect(result.outputTokens).toBe(950);
      expect(result.totalTokens).toBe(7150);
      expect(result.isEstimated).toBe(false);
    });

    it('parses key-value prompt and completion token lines', () => {
      const stdout = `
        prompt_tokens: 3500
        completion_tokens: 720
        total_tokens: 4220
      `;
      const result = parseTokenUsage(stdout, 'opencode');
      expect(result.inputTokens).toBe(3500);
      expect(result.outputTokens).toBe(720);
      expect(result.totalTokens).toBe(4220);
      expect(result.isEstimated).toBe(false);
    });
  });

  describe('Fallback Heuristic Estimation', () => {
    it('estimates tokens based on prompt length and stdout length when no pattern matches', () => {
      const prompt = 'Please implement the auth middleware in src/auth.ts'; // 51 chars -> ~13 tokens
      const stdout = 'Creating file src/auth.ts... Done! Process exited with 0.'; // 56 chars -> 14 tokens

      const result = parseTokenUsage(stdout, 'claude', { prompt });
      expect(result.isEstimated).toBe(true);
      expect(result.inputTokens).toBe(Math.ceil(prompt.length / 4));
      expect(result.outputTokens).toBe(Math.ceil(stdout.length / 4));
      expect(result.totalTokens).toBe(result.inputTokens + result.outputTokens);
      expect(result.cacheReadTokens).toBe(0);
      expect(result.cacheWriteTokens).toBe(0);
    });

    it('honors custom charsPerToken in options', () => {
      const prompt = 'Short prompt'; // 12 chars
      const stdout = 'Output response'; // 15 chars

      const result = parseTokenUsage(stdout, 'codex', { prompt, charsPerToken: 3 });
      expect(result.isEstimated).toBe(true);
      expect(result.inputTokens).toBe(4); // 12 / 3
      expect(result.outputTokens).toBe(5); // 15 / 3
      expect(result.totalTokens).toBe(9);
    });

    it('estimates gracefully when only stdout is present without prompt', () => {
      const stdout = 'A'.repeat(400); // 400 chars -> 100 tokens total (30 input, 70 output)
      const estimation = estimateTokensFromText(stdout);
      expect(estimation.inputTokens).toBe(30);
      expect(estimation.outputTokens).toBe(70);
      expect(estimation.totalTokens).toBe(100);
    });

    it('returns zero tokens when text and prompt are empty', () => {
      const estimation = estimateTokensFromText('');
      expect(estimation.inputTokens).toBe(0);
      expect(estimation.outputTokens).toBe(0);
      expect(estimation.totalTokens).toBe(0);
    });
  });

  describe('Edge cases and safety', () => {
    it('handles ANSI wrapped numbers in summary lines', () => {
      const stdout =
        'Total tokens: \x1b[32m12,000\x1b[0m (input: \x1b[33m10,000\x1b[0m, output: \x1b[34m2,000\x1b[0m)';
      const result = parseTokenUsage(stdout, 'claude');
      expect(result.inputTokens).toBe(10000);
      expect(result.outputTokens).toBe(2000);
      expect(result.totalTokens).toBe(12000);
      expect(result.isEstimated).toBe(false);
    });

    it('defaults agy harness to cross-harness pattern discovery', () => {
      const stdout = 'Tokens used: 4,000 input, 1,200 output';
      const result = parseTokenUsage(stdout, 'agy');
      expect(result.harness).toBe('agy');
      expect(result.inputTokens).toBe(4000);
      expect(result.outputTokens).toBe(1200);
      expect(result.isEstimated).toBe(false);
    });
  });
});
