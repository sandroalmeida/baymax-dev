import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgyAdapter } from '../src/supervisor/adapters/agy.js';
import { ProcessSupervisor } from '../src/supervisor/supervisor.js';
import {
  HarnessEventStream,
  createAgyEventParser,
  type HarnessEvent,
} from '../src/supervisor/events.js';
import { stageCommand } from '../src/supervisor/compatibility.js';
import { runRefinementPhase } from '../src/orchestrator/phases/refine.js';
import { OUTCOME_REPORT_SCHEMA } from '../src/orchestrator/outcomeReport.js';
import { TranscriptWriter, readTranscript } from '../src/orchestrator/transcript.js';
import { readAgyModels } from '../src/supervisor/modelDiscovery.js';
import { replyAvailability } from '../ui/src/replyAvailability.js';
import { AGY_REPLY_REASON } from '../src/types/agy.js';
import { tokenUsageFromEvents } from '../src/cost/tokenParser.js';
import { applyAlignment, previewAlignment } from '../src/skills/install.js';
import { seededPhaseSkills } from '../src/supervisor/smoke.js';
import { unalignedStages } from '../src/skills/startCheck.js';

const FIXTURE = fs.readFileSync(
  path.join(import.meta.dirname, 'fixtures/harness-events/agy-stream.jsonl'),
  'utf8',
);
const report = (status: string) =>
  `<html><div class="eyebrow">Issue · Task</div><h1>Probe</h1><div class="meta-row"><span><b>Status</b> <span class="badge">${status}</span></span></div></html>`;

describe('Antigravity CLI adapter', () => {
  let directory: string;
  let binary: string;
  let supervisor: ProcessSupervisor;
  beforeEach(() => {
    directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'baymax-agy-test-')));
    binary = path.join(directory, 'agy');
    fs.writeFileSync(
      binary,
      `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const prompt = args[args.indexOf('-p') + 1];
fs.writeFileSync('invocation.json', JSON.stringify({ args, cwd: process.cwd() }));
const emit = (event) => console.log(JSON.stringify(event));
if (prompt === 'auth') { console.error('Not signed in. Run agy to sign in.'); process.exit(2); }
if (prompt === 'model') { console.error('Unknown model/effort combination'); process.exit(3); }
if (prompt === 'hang') { emit({event:'init',conversation_id:'s'}); setInterval(() => {}, 1000); }
else if (prompt === 'missing') { console.log('no final result'); }
else if (prompt === 'fixture') { process.stdout.write(fs.readFileSync(${JSON.stringify(path.join(import.meta.dirname, 'fixtures/harness-events/agy-stream.jsonl'))})); }
else if (prompt === 'cached-usage') {
  emit({event:'step_update',step_update:{step_type:'agent_response',step_index:3,state:'DONE',text_delta:'Cached response\\n',usage:{input_tokens:10302,cache_read_tokens:8113,output_tokens:582}}});
  emit({event:'step_update',step_update:{step_type:'checkpoint',step_index:4,state:'DONE',usage:{input_tokens:116,cache_read_tokens:0,output_tokens:7}}});
  emit({event:'result',result:{status:'SUCCESS',usage:{input_tokens:10418,cache_read_tokens:8113,output_tokens:589,thinking_tokens:551,total_tokens:11007}}});
}
else if (prompt.startsWith('failed-tool')) {
  const step = {step_type:'tool',step_index:4,tool_name:'run_command',tool_info:{name:'run_command',parameters:{CommandLine:'fixture-command'}}};
  if (prompt === 'failed-tool-pair') emit({event:'step_update',step_update:{...step,state:'ACTIVE'}});
  emit({event:'step_update',step_update:{...step,state:'DONE',tool_info:{...step.tool_info,output:prompt === 'failed-tool-pair' ? 'Partial output' : undefined,error:{type:'tool_error',message:'Fixture command failed'}}}});
  emit({event:'result',result:{status:'SUCCESS',response:'Recovered'}});
}
else {
  emit({event:'init',conversation_id:'s'});
  if (prompt === 'fragments') {
    ['Anti', 'gravity', '\\n'].forEach((text_delta, index) => emit({event:'step_update',step_update:{step_type:'text',step_index:0,state:index === 2 ? 'DONE' : 'ACTIVE',text_delta}}));
  }
  if (prompt.startsWith('/')) fs.writeFileSync(prompt.split('\\n')[0].split(' ')[1], ${JSON.stringify(report('Ready'))});
  const outcome = prompt.includes('ask-owner') ? 'needs_owner_decision' : 'completed';
  emit({event:'result',result: prompt === 'malformed' ? null : {
    conversation_id:'s', status: prompt === 'incomplete' ? 'INCOMPLETE' : 'SUCCESS',
    structured_output: prompt === 'no-schema' ? undefined : prompt.includes('null-schema') ? null : {outcome,summary:'Probe finished',questions:outcome === 'completed' ? [] : ['Which option?']}
  }});
}
`,
      { mode: 0o755 },
    );
    supervisor = new ProcessSupervisor({ autoCleanupOnExit: false });
  });
  afterEach(() => {
    supervisor.dispose();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const adapter = () =>
    new AgyAdapter({
      binaryPath: binary,
      supervisor,
      model: 'gemini-3.8-flash-low',
      reasoningEffort: 'low',
    });

  it('passes only verified flags, records the real command/cwd, and adds no credentials', async () => {
    const invocation = vi.fn();
    const a = adapter();
    const result = await a.execute('success', directory, {
      outputSchema: OUTCOME_REPORT_SCHEMA,
      sandbox: 'sandbox',
      onInvocation: invocation,
      env: { GEMINI_API_KEY: 'must-not-be-forwarded' },
    });
    const actual = JSON.parse(fs.readFileSync(path.join(directory, 'invocation.json'), 'utf8'));
    expect(result.exitCode).toBe(0);
    expect(invocation).toHaveBeenCalledExactlyOnceWith({ command: binary, ...actual, env: {} });
    const args = actual.args as string[];
    expect(args).toContain('--sandbox');
    expect(args).not.toContain('--disable-slash-commands');
    expect(args).not.toContain('--dangerously-skip-permissions');
    expect(args[args.indexOf('--json-schema') + 1]).toBe(JSON.stringify(OUTCOME_REPORT_SCHEMA));
    expect(new Set(args.filter((arg) => arg.startsWith('-')))).toEqual(
      new Set(
        stageCommand({
          harness: 'agy',
          model: 'gemini-3.8-flash-low',
          effort: 'low',
          sandbox: 'sandbox',
        })!.flags,
      ),
    );
  });

  it('renders observed tools/text, retains raw events in a transcript and counts only final usage', async () => {
    const writer = new TranscriptWriter(path.join(directory, 'transcripts'), 'agy-execution');
    const events: HarnessEvent[] = [];
    const text: string[] = [];
    const result = await adapter().execute('fixture', directory, {
      onEvent: (event) => {
        events.push(event);
        writer.append('event', { event }, new Date().toISOString());
      },
      onStdoutChunk: (chunk) => text.push(chunk),
    });
    writer.close();
    expect(result).toMatchObject({
      exitCode: 0,
      processExitCode: 0,
      sessionId: 'agy-fixture-session',
      structuredOutput: { outcome: 'completed', summary: 'BAYMAX_SKILL_OK' },
      usage: { inputTokens: 45474, outputTokens: 275, reasoningTokens: 0 },
    });
    expect(events.some((event) => event.kind === 'tool_call')).toBe(true);
    expect(events.some((event) => event.kind === 'tool_result')).toBe(true);
    expect(text.join('')).toBe(result.stdout);
    const saved = readTranscript(path.join(directory, 'transcripts'), 'agy-execution', {
      limit: 200,
    }).lines;
    expect(
      saved.some(
        (line) =>
          line.event?.kind === 'turn_completed' &&
          (line.event.raw as { event: string }).event === 'result',
      ),
    ).toBe(true);
  });

  it('handles fragmented JSON and preserves unknown envelopes', () => {
    const observed: HarnessEvent[] = [];
    const stream = new HarnessEventStream(
      createAgyEventParser(),
      { onEvent: (event) => observed.push(event) },
      'event',
    );
    const source = '{"event":"new-event","extra":true}\n' + FIXTURE;
    for (let i = 0; i < source.length; i += 17) stream.push(source.slice(i, i + 17));
    stream.flush();
    expect(observed[0]).toEqual({ kind: 'unknown', raw: { event: 'new-event', extra: true } });
    expect(stream.sessionId).toBe('agy-fixture-session');
    expect(stream.usage?.inputTokens).toBe(45474);
  });
  it('records separate uncached input/cache counts once from terminal usage', async () => {
    const result = await adapter().execute('cached-usage', directory);
    expect(result.usage).toEqual({
      inputTokens: 10418,
      cachedInputTokens: 8113,
      cacheWriteTokens: 0,
      outputTokens: 589,
      reasoningTokens: 551,
    });
    expect(tokenUsageFromEvents(result.usage!, 'agy')).toMatchObject({
      inputTokens: 10418,
      outputTokens: 589,
      totalTokens: 11007,
      cacheReadTokens: 8113,
      isEstimated: false,
    });
  });
  it.each(['failed-tool-only', 'failed-tool-pair'])(
    'shows native DONE tool errors for %s and retains raw detail',
    async (prompt) => {
      const events: HarnessEvent[] = [];
      const text: string[] = [];
      const writer = new TranscriptWriter(path.join(directory, 'transcripts'), 'failed-tool');
      const result = await adapter().execute(prompt, directory, {
        onEvent: (event) => {
          events.push(event);
          writer.append('event', { event }, new Date().toISOString());
        },
        onStdoutChunk: (chunk) => text.push(chunk),
      });
      writer.close();
      expect(result.exitCode).toBe(0); // A recovered tool error need not fail the terminal result.
      expect(events.filter((event) => event.kind === 'tool_call')).toHaveLength(1);
      const tool = events.find((event) => event.kind === 'tool_result');
      expect(tool).toMatchObject({
        isError: true,
        output:
          prompt === 'failed-tool-pair'
            ? 'Partial output\ntool_error: Fixture command failed'
            : 'tool_error: Fixture command failed',
      });
      expect(result.stdout).toContain('tool_error: Fixture command failed');
      expect(text.join('')).toBe(result.stdout);
      expect(
        readTranscript(path.join(directory, 'transcripts'), 'failed-tool', { limit: 200 }).lines,
      ).toContainEqual(
        expect.objectContaining({
          event: expect.objectContaining({
            kind: 'tool_result',
            isError: true,
            raw: expect.objectContaining({
              step_update: expect.objectContaining({
                tool_info: expect.objectContaining({
                  error: { type: 'tool_error', message: 'Fixture command failed' },
                }),
              }),
            }),
          }),
        }),
      );
    },
  );
  it('concatenates ACTIVE/DONE text fragments exactly and retains each raw update', async () => {
    const events: HarnessEvent[] = [];
    const text: string[] = [];
    const result = await adapter().execute('fragments', directory, {
      onEvent: (event) => events.push(event),
      onStdoutChunk: (chunk) => text.push(chunk),
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe('Antigravity\n');
    expect(result.lastMessage).toBe('Antigravity\n');
    expect(text).toEqual(['Anti', 'gravity', '\n']);
    expect(events.filter((event) => event.kind === 'text')).toEqual(
      ['Anti', 'gravity', '\n'].map((fragment, index) => ({
        kind: 'text',
        text: fragment,
        delta: true,
        raw: {
          event: 'step_update',
          step_update: {
            step_type: 'text',
            step_index: 0,
            state: index === 2 ? 'DONE' : 'ACTIVE',
            text_delta: fragment,
          },
        },
      })),
    );
  });
  it('reports denied actions even when the CLI reports SUCCESS', () => {
    const stream = new HarnessEventStream(createAgyEventParser(), {}, 'event');
    stream.push(
      JSON.stringify({
        event: 'result',
        result: {
          status: 'SUCCESS',
          denied_actions: [{ action: 'write_file', display_name: 'ReplaceFileContent' }],
        },
      }) + '\n',
    );
    expect(stream.errorText).toContain('ReplaceFileContent');
    expect(stream.errorText).toContain('accept-edits');
  });

  it.each(['missing', 'malformed', 'incomplete', 'no-schema', 'null-schema'])(
    'fails %s even with process exit zero',
    async (prompt) => {
      const result = await adapter().execute(prompt, directory, {
        outputSchema: OUTCOME_REPORT_SCHEMA,
      });
      expect(result.exitCode).toBe(1);
      expect(result.processExitCode).toBe(0);
      expect(result.errorText).toBeTruthy();
      expect(result.structuredOutput).toBeUndefined();
    },
  );
  it.each([
    ['auth', 2, 'sign in'],
    ['model', 3, 'model/effort'],
  ])('retains the native %s failure without fallback', async (prompt, code, message) => {
    const result = await adapter().execute(String(prompt), directory);
    expect(result.exitCode).toBe(code);
    expect(result.stderr).toContain(message);
  });
  it('distinguishes a missing installation', async () => {
    const result = await new AgyAdapter({
      binaryPath: path.join(directory, 'missing'),
      supervisor,
    }).execute('test', directory);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain('ENOENT');
  });
  it('rejects unsupported effort, permission and continuation before spawn', () => {
    const spawn = vi.spyOn(supervisor, 'spawnProcess');
    expect(() => adapter().buildArgs('p', { reasoningEffort: 'ultra' })).toThrow('effort');
    expect(() => adapter().buildArgs('p', { sandbox: 'bypassPermissions' })).toThrow('sandbox');
    expect(() => adapter().buildArgs('p', { resumeSessionId: 's' })).toThrow(AGY_REPLY_REASON);
    expect(spawn).not.toHaveBeenCalled();
    expect(
      replyAvailability(
        { reason: 'AGENT_HALTED', executionId: 'e' },
        { id: 'e', state: 'finished', harness: 'agy', haltReason: null, sessionId: 's' },
      ),
    ).toEqual({ available: false, why: AGY_REPLY_REASON });
  });
  it('times out and cancels through the shared supervisor', async () => {
    const timed = await adapter().execute('hang', directory, { timeoutMs: 100 });
    expect(timed.timedOut).toBe(true);
    expect(timed.exitCode).not.toBe(0);
    const spawned = new Promise<void>((resolve) => supervisor.once('spawn', () => resolve()));
    const active = adapter().execute('hang', directory);
    await spawned;
    supervisor.killAll();
    const cancelled = await active;
    expect(cancelled.signal).toBe('SIGTERM');
    expect(cancelled.exitCode).not.toBe(0);
  });
  it('passes schema owner questions to the existing phase halt contract', async () => {
    const file = path.join(directory, 'task.html');
    fs.writeFileSync(file, report('Open'));
    const result = await runRefinementPhase({
      taskFilePath: file,
      workingDirectory: directory,
      skill: 'ask-owner',
      adapter: adapter(),
    });
    expect(result).toMatchObject({
      success: false,
      taskStatus: 'Ready',
      shouldHalt: true,
      haltReason: 'NEEDS_OWNER_DECISION',
      outcomeReport: { questions: ['Which option?'] },
    });
  });
  it('halts refinement on a null requested outcome even after the CLI edits the badge', async () => {
    const file = path.join(directory, 'task.html');
    fs.writeFileSync(file, report('Open'));
    const result = await runRefinementPhase({
      taskFilePath: file,
      workingDirectory: directory,
      skill: 'null-schema',
      adapter: adapter(),
    });
    expect(result.success).toBe(false);
    expect(result.shouldHalt).toBe(true);
    expect(result.exitCode).toBe(1);
    expect(result.haltReason).toBe('HARNESS_EXECUTION_FAILED');
    expect(fs.readFileSync(file, 'utf8')).toContain('Ready');
    expect(result.error).toContain('structured output');
  });
  it('discovers CLI model slugs/efforts and treats failed or malformed sources as incomplete', async () => {
    expect(
      await readAgyModels(async (_binary, args) =>
        args[0] === 'models'
          ? 'Fetching available models...\ngemini-flash\tGemini Flash\n'
          : '--effort level (low|medium|high|xhigh|max)',
      ),
    ).toMatchObject({
      harness: 'agy',
      complete: true,
      models: [{ model: 'gemini-flash', displayName: 'Gemini Flash' }],
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    });
    expect(
      await readAgyModels(async () => {
        throw new Error('authentication expired');
      }),
    ).toMatchObject({
      complete: false,
      models: [],
      error: expect.stringContaining('authentication expired'),
    });
    expect(await readAgyModels(async () => 'unexpected format')).toMatchObject({
      complete: false,
      models: [],
    });
  });
  it('aligns Antigravity skills in its CLI directory and detects missing/drifted copies', async () => {
    const skills = seededPhaseSkills().skills;
    const opts = {
      homeDir: path.join(directory, 'home'),
      agents: ['agy' as const],
      backupRoot: path.join(directory, 'backups'),
    };
    const stage = { harness: 'agy', model: 'gemini-flash', skill: 'refine-report' };
    const pipeline = { refine: stage, implement: stage, review: stage, rework: stage };
    const store = { getSkill: (key: string) => skills.find((skill) => skill.key === key) ?? null };
    expect(await unalignedStages([pipeline], store, opts.homeDir)).toHaveLength(4);
    expect(
      (await previewAlignment(skills, opts))[0]!.skills.every(
        (skill) => skill.status === 'missing',
      ),
    ).toBe(true);
    await applyAlignment(skills, opts);
    expect(await unalignedStages([pipeline], store, opts.homeDir)).toEqual([]);
    expect(
      (await previewAlignment(skills, opts))[0]!.skills.every(
        (skill) => skill.status === 'aligned',
      ),
    ).toBe(true);
    const file = path.join(opts.homeDir, '.gemini/antigravity-cli/skills/refine-report/SKILL.md');
    fs.appendFileSync(file, 'changed');
    expect(
      (await unalignedStages([pipeline], store, opts.homeDir)).every(
        (stage) => stage.status === 'differs',
      ),
    ).toBe(true);
    expect(
      (await previewAlignment(skills, opts))[0]!.skills.find(
        (skill) => skill.key === 'refine-report',
      )!.status,
    ).toBe('differs');
  });
});
