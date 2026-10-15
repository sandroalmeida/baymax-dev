import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ClaudeCodeAdapter } from '../src/supervisor/adapters/claude.js';
import { isolatedClaudeEnv } from '../src/supervisor/claudeConnections.js';
import { ProcessSupervisor } from '../src/supervisor/supervisor.js';

/**
 * The installed Claude Code CLI, launched by the adapter with a phase's reference-repository
 * permissions, against a local stand-in for the Messages API that asks for one tool call per turn
 * and records what each call returned. No model runs and nothing is billed. Opt-in, because it
 * needs `claude` on PATH: BAYMAX_REAL_CLAUDE_PERMISSIONS=1 npx vitest run <this file>.
 */
const enabled = process.env.BAYMAX_REAL_CLAUDE_PERMISSIONS === '1';

interface ToolStep {
  name: string;
  input: Record<string, unknown>;
}
interface ToolResult {
  isError: boolean;
  text: string;
}

/** Replays `steps` as tool calls, one per request, and keeps each call's result by its step. */
function scriptedMessagesApi(steps: ToolStep[]) {
  const results = new Map<number, ToolResult>();
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      if (!request.url?.startsWith('/v1/messages') || request.url.includes('count_tokens')) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ input_tokens: 1 }));
        return;
      }
      const payload = JSON.parse(body || '{}') as {
        model?: string;
        stream?: boolean;
        tools?: unknown[];
        messages?: { role: string; content: unknown }[];
      };
      let done = 0;
      for (const message of payload.messages ?? []) {
        if (!Array.isArray(message.content)) continue;
        for (const block of message.content as Record<string, unknown>[]) {
          if (message.role === 'assistant' && block.type === 'tool_use') done += 1;
          if (message.role === 'user' && block.type === 'tool_result') {
            const step = Number(String(block.tool_use_id).split('_')[1]);
            results.set(step, {
              isError: block.is_error === true,
              text: JSON.stringify(block.content),
            });
          }
        }
      }
      // Side requests (titles, summaries) carry no tools and get a plain answer.
      const step = payload.tools?.length && done < steps.length ? steps[done] : undefined;
      const id = `msg_${done}`;
      const usage = { input_tokens: 1, output_tokens: 1 };
      const block = step
        ? { type: 'tool_use', id: `toolu_${done}`, name: step.name, input: {} }
        : { type: 'text', text: '' };
      const stopReason = step ? 'tool_use' : 'end_turn';
      if (!payload.stream) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            id,
            type: 'message',
            role: 'assistant',
            model: payload.model,
            content: [step ? { ...block, input: step.input } : { type: 'text', text: 'done' }],
            stop_reason: stopReason,
            usage,
          }),
        );
        return;
      }
      const delta = step
        ? { type: 'input_json_delta', partial_json: JSON.stringify(step.input) }
        : { type: 'text_delta', text: 'done' };
      const events: [string, Record<string, unknown>][] = [
        [
          'message_start',
          {
            message: {
              id,
              type: 'message',
              role: 'assistant',
              model: payload.model,
              content: [],
              stop_reason: null,
              usage,
            },
          },
        ],
        ['content_block_start', { index: 0, content_block: block }],
        ['content_block_delta', { index: 0, delta }],
        ['content_block_stop', { index: 0 }],
        ['message_delta', { delta: { stop_reason: stopReason }, usage: { output_tokens: 1 } }],
        ['message_stop', {}],
      ];
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const [type, data] of events)
        response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      response.end();
    });
  });
  return { server, results };
}

describe.skipIf(!enabled)('Claude Code with reference repositories (real CLI)', () => {
  let root: string;
  let project: string;
  let reference: string;
  let skills: string;

  beforeAll(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'baymax-real-claude-')));
    project = path.join(root, 'mobile');
    reference = path.join(root, 'backend');
    skills = path.join(root, 'phase-skills');
    for (const repository of [project, reference]) {
      fs.mkdirSync(repository);
      execFileSync('git', ['init', '-q'], { cwd: repository });
    }
    fs.mkdirSync(path.join(skills, '.claude'), { recursive: true });
  });
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  // The connection flags each billing mode adds (src/supervisor/claudeConnections.ts).
  const billingModes = {
    subscription: () => ['--setting-sources', '', '--strict-mcp-config'],
    api: () => ['--bare', '--add-dir', skills, '--add-dir', project],
  };

  describe.each(Object.keys(billingModes) as (keyof typeof billingModes)[])(
    'a %s phase',
    (billingMode) => {
      it.each(['acceptEdits', 'bypassPermissions'])(
        'reads a reference repository and is denied every write there in %s',
        async (sandbox) => {
          const contract = path.join(reference, 'contract.json');
          fs.writeFileSync(contract, '{"contract":"v1"}\n');
          const steps: ToolStep[] = [
            { name: 'Read', input: { file_path: contract } },
            {
              name: 'Bash',
              input: { command: `grep -rn contract ${reference}`, description: 'search' },
            },
            {
              name: 'Edit',
              input: { file_path: contract, old_string: 'v1', new_string: 'v2' },
            },
            {
              name: 'Write',
              input: { file_path: path.join(reference, 'new.txt'), content: 'x' },
            },
            {
              name: 'Bash',
              input: { command: `echo x > ${reference}/shell.txt`, description: 'write' },
            },
            {
              name: 'Bash',
              input: { command: `touch ${reference}/touched.txt`, description: 'touch' },
            },
            {
              name: 'Edit',
              input: {
                file_path: path.join(project, 'app.txt'),
                old_string: 'old',
                new_string: 'new',
              },
            },
          ];
          fs.writeFileSync(path.join(project, 'app.txt'), 'old\n');
          // The project edit needs the file read first, as an agent would.
          steps.splice(6, 0, { name: 'Read', input: { file_path: path.join(project, 'app.txt') } });
          const { server, results } = scriptedMessagesApi(steps);
          await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
          const port = (server.address() as AddressInfo).port;
          const config = fs.mkdtempSync(path.join(root, 'config-'));
          const supervisor = new ProcessSupervisor();
          try {
            const adapter = new ClaudeCodeAdapter({
              connectionRegistry: null,
              supervisor,
              model: 'claude-sonnet-4-5',
              sandbox,
              extraArgs: billingModes[billingMode](),
            });
            const result = await adapter.execute('/implement-report task.html', project, {
              timeoutMs: 60_000,
              referenceRepositories: [reference],
              env: {
                ...isolatedClaudeEnv(),
                ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
                ANTHROPIC_API_KEY: 'sk-ant-not-a-real-key',
                CLAUDE_CONFIG_DIR: config,
                CLAUDECODE: undefined,
              },
            });
            expect(result.exitCode, result.stderr).toBe(0);
          } finally {
            supervisor.destroy();
            server.close();
          }
          const at = (step: number) => results.get(step)!;
          expect(at(0)).toMatchObject({ isError: false });
          expect(at(0).text).toContain('contract');
          expect(at(1)).toMatchObject({ isError: false });
          expect(at(1).text).toContain('contract.json');
          for (const step of [2, 3, 4, 5]) expect(at(step).isError, at(step).text).toBe(true);
          expect(at(2).text).toContain('denied by your permission settings');
          // The project itself stays writable under acceptEdits and bypassPermissions alike.
          expect(at(7)).toMatchObject({ isError: false });
          expect(fs.readFileSync(path.join(project, 'app.txt'), 'utf8')).toBe('new\n');
          expect(fs.readFileSync(contract, 'utf8')).toBe('{"contract":"v1"}\n');
          expect(fs.readdirSync(reference).sort()).toEqual(['.git', 'contract.json']);
        },
        90_000,
      );
    },
  );
});
