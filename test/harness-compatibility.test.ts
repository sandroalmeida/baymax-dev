import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  HarnessCompatibilityChecker,
  createHelpRunner,
  defaultFingerprint,
  replyCommand,
  stageCommand,
  type BinaryFingerprint,
  type HelpRunner,
} from '../src/supervisor/compatibility.js';
import { ClaudeCodeAdapter } from '../src/supervisor/adapters/claude.js';
import { CodexAdapter } from '../src/supervisor/adapters/codex.js';
import { OpenCodeAdapter } from '../src/supervisor/adapters/opencode.js';

/** What a phase run passes its adapter to ask for the outcome report. */
const REPORT = { outputSchema: { type: 'object' }, outputSchemaPath: '/data/schemas/report.json' };

const CODEX_HELP = `Usage: codex exec [OPTIONS] [PROMPT]
  -c, --config <key=value>
  -m, --model <MODEL>
      --output-schema <FILE>
      --json
      --full-auto`;

function runner(outputs: Record<string, string | Error>): HelpRunner & { calls: string[] } {
  const calls: string[] = [];
  const run = vi.fn(async (binary: string, args: string[]) => {
    const key = `${binary} ${args.join(' ')}`;
    calls.push(key);
    const output = outputs[key];
    if (output === undefined || output instanceof Error) {
      throw output ?? Object.assign(new Error(`spawn ${binary} ENOENT`), { code: 'ENOENT' });
    }
    return output;
  });
  return Object.assign(run, { calls });
}

/** A checker whose binaries all resolve, unless the runner says ENOENT. */
const checker = (run: HelpRunner, fingerprint: BinaryFingerprint = async () => 'installed') =>
  new HarnessCompatibilityChecker(run, fingerprint);

const stage = (harness: string, effort?: string) => ({
  harness,
  model: 'm',
  ...(effort ? { effort } : {}),
});

describe('stageCommand', () => {
  it('names the binary, help invocation and flags each adapter emits', () => {
    expect(stageCommand(stage('claude'))).toEqual({
      binary: 'claude',
      helpArgs: ['--help'],
      flags: ['--model', '--json-schema', '--output-format', '--verbose', '-p'],
    });
    expect(stageCommand(stage('codex', 'high'))).toEqual({
      binary: 'codex',
      helpArgs: ['exec', '--help'],
      flags: ['--model', '-c', '--output-schema', '--json'],
    });
    expect(stageCommand(stage('codex'))!.flags).toEqual(['--model', '--output-schema', '--json']);
    expect(stageCommand(stage('claude', 'max'))!.flags).toEqual([
      '--model',
      '--effort',
      '--json-schema',
      '--output-format',
      '--verbose',
      '-p',
    ]);
    expect(stageCommand(stage('homelab'))!.binary).toBe('opencode');
    expect(stageCommand(stage('agy'))).toMatchObject({ binary: 'agy', helpArgs: ['--help'] });
  });

  it('checks exactly the flags the adapters emit for a stage', () => {
    const flagsOf = (args: string[]) => args.filter((arg) => arg.startsWith('-') && arg !== '--');
    expect(
      flagsOf(
        new CodexAdapter().buildArgs('p', { model: 'm', reasoningEffort: 'high', ...REPORT }),
      ),
    ).toEqual(stageCommand(stage('codex', 'high'))!.flags);
    expect(flagsOf(new CodexAdapter().buildArgs('p', { model: 'm', ...REPORT }))).toEqual(
      stageCommand(stage('codex'))!.flags,
    );
    expect(
      flagsOf(
        new ClaudeCodeAdapter().buildArgs('p', { model: 'm', reasoningEffort: 'high', ...REPORT }),
      ),
    ).toEqual(stageCommand(stage('claude', 'high'))!.flags);
    expect(flagsOf(new ClaudeCodeAdapter().buildArgs('p', { model: 'm', ...REPORT }))).toEqual(
      stageCommand(stage('claude'))!.flags,
    );
    expect(
      flagsOf(
        new OpenCodeAdapter().buildArgs('p', { model: 'openrouter/qwen/qwen3.7-flash' }, '/repo'),
      ),
    ).toEqual(stageCommand(stage('opencode'))!.flags);
  });
});

describe('the command that continues a session with a reply (M8.4·1)', () => {
  it('names the resume command and the flags a reply passes', () => {
    expect(replyCommand(stage('claude', 'high'))).toEqual({
      binary: 'claude',
      helpArgs: ['--help'],
      flags: [
        '--model',
        '--effort',
        '--json-schema',
        '--output-format',
        '--verbose',
        '--resume',
        '-p',
      ],
    });
    expect(replyCommand(stage('codex'))).toEqual({
      binary: 'codex',
      helpArgs: ['exec', 'resume', '--help'],
      flags: ['--model', '--output-schema', '--json'],
    });
    // The effort and the sandbox both go as -c on `exec resume`, which has no --sandbox.
    expect(replyCommand(stage('codex', 'high'))!.flags).toContain('-c');
    const sandboxed = replyCommand({ ...stage('codex'), sandbox: 'workspace-write' })!.flags;
    expect(sandboxed).toEqual(['--model', '-c', '--output-schema', '--json']);
    expect(replyCommand({ ...stage('claude'), sandbox: 'acceptEdits' })!.flags).toContain(
      '--permission-mode',
    );
    // No adapter of these can continue a session.
    for (const harness of ['agy']) {
      expect(replyCommand(stage(harness))).toBeNull();
    }
    expect(replyCommand(stage('opencode'))!.flags).toContain('--session');
  });

  it('lists exactly the flags the adapters emit for a reply', () => {
    // `--` ends the options before the message; it is not a flag a CLI lists.
    const flagsOf = (args: string[]) => args.filter((arg) => /^-/.test(arg) && arg !== '--');
    const reply = { ...REPORT, resumeSessionId: 'session-1' };
    expect([
      ...new Set(
        flagsOf(
          new CodexAdapter({ model: 'm', reasoningEffort: 'high', sandbox: 'read-only' }).buildArgs(
            'Go on',
            reply,
          ),
        ),
      ),
    ]).toEqual(replyCommand({ ...stage('codex', 'high'), sandbox: 'read-only' })!.flags);
    expect(
      flagsOf(
        new ClaudeCodeAdapter({ model: 'm', reasoningEffort: 'high' }).buildArgs('Go on', reply),
      ),
    ).toEqual(replyCommand(stage('claude', 'high'))!.flags);
  });

  it('reads the resume command’s own help, and names the flag it lacks', async () => {
    const run = runner({
      'codex exec --help': CODEX_HELP,
      // `exec resume` lists its own flags; here it has lost --output-schema.
      'codex exec resume --help':
        'Usage: codex exec resume\n  -m, --model <MODEL>\n  -c, --config\n  --json',
      'codex --version': 'codex-cli 0.159.3',
      'claude --help':
        '  --model <model>\n  --json-schema <schema>\n  --output-format\n  --verbose\n  -p, --print',
      'claude --version': '2.1.293 (Claude Code)',
    });
    const check = checker(run);
    expect(await check.checkStage('implement', stage('codex'))).toEqual([]);
    expect(await check.checkReply('implement', stage('codex'))).toEqual([
      expect.objectContaining({
        kind: 'unsupported-flag',
        flag: '--output-schema',
        message:
          'implement: codex codex-cli 0.159.3 does not accept --output-schema (harness codex)',
      }),
    ]);
    expect(run.calls).toContain('codex exec resume --help');
    // Claude starts a phase without --resume, and cannot send a reply without it.
    expect(await check.checkStage('refine', stage('claude'))).toEqual([]);
    expect((await check.checkReply('refine', stage('claude'))).map((issue) => issue.flag)).toEqual([
      '--resume',
    ]);
    expect(await check.checkReply('refine', stage('opencode'))).toEqual([
      expect.objectContaining({ kind: 'missing-binary' }),
    ]);
  });
});

describe('HarnessCompatibilityChecker', () => {
  it('passes a stage whose CLI lists every flag', async () => {
    const run = runner({
      'codex exec --help': CODEX_HELP,
      'codex --version': 'codex-cli 0.144.1\n',
    });
    const issues = await checker(run).checkStage('implement', stage('codex', 'high'));
    expect(issues).toEqual([]);
  });

  it('names the flag and CLI version a stage would be refused for', async () => {
    const run = runner({
      'codex exec --help':
        'Usage: codex exec\n  -m, --model <MODEL>\n  --output-schema <FILE>\n  --json\n  --reasoning-effort-x',
      'codex --version': 'codex-cli 0.144.1',
    });
    const issues = await checker(run).checkStage('review', stage('codex', 'high'));
    expect(issues).toEqual([
      expect.objectContaining({
        kind: 'unsupported-flag',
        flag: '-c',
        version: 'codex-cli 0.144.1',
        message: 'review: codex codex-cli 0.144.1 does not accept -c (harness codex)',
      }),
    ]);
  });

  it('does not take a longer flag as the one being checked', async () => {
    const run = runner({
      'claude --help':
        '  --model-override <m>\n  -p, --print\n  --json-schema <schema>\n  --output-format <format>\n  --verbose',
      'claude --version': '1',
    });
    const issues = await checker(run).checkStage('refine', stage('claude'));
    expect(issues.map((issue) => issue.flag)).toEqual(['--model']);
  });

  it('reports a binary that cannot be started', async () => {
    const issues = await checker(runner({})).checkStage('refine', stage('opencode'));
    expect(issues).toEqual([
      expect.objectContaining({
        kind: 'missing-binary',
        binary: 'opencode',
        message: 'refine: "opencode" is not installed or not on PATH (harness opencode)',
      }),
    ]);
  });

  it('reports a harness with no adapter', async () => {
    const issues = await checker(runner({})).checkStage('review', stage('unknown'));
    expect(issues).toEqual([expect.objectContaining({ kind: 'no-adapter', harness: 'unknown' })]);
  });

  it('reads each CLI once per start and reports each distinct issue once across pipelines', async () => {
    const run = runner({
      'claude --help':
        '  --model <m>\n  --json-schema <schema>\n  --output-format <format>\n  --verbose',
      'claude --version': '2.1.284 (Claude Code)',
    });
    const claude = stage('claude');
    const pipeline = { refine: claude, implement: claude, review: claude, rework: claude };
    const check = checker(run);
    const issues = await check.checkPipelines([pipeline, pipeline]);
    expect(issues.map((issue) => issue.message)).toEqual([
      'refine: claude 2.1.284 (Claude Code) does not accept -p (harness claude)',
      'implement: claude 2.1.284 (Claude Code) does not accept -p (harness claude)',
      'review: claude 2.1.284 (Claude Code) does not accept -p (harness claude)',
      'rework: claude 2.1.284 (Claude Code) does not accept -p (harness claude)',
    ]);
    expect(run.calls).toEqual(['claude --version', 'claude --help']);
    // A later start reads the version again (the help stays cached while it is unchanged).
    await check.checkPipelines([pipeline]);
    expect(run.calls).toEqual(['claude --version', 'claude --help', 'claude --version']);
  });

  it('re-reads a CLI once it is installed, without a restart', async () => {
    let installed = false;
    const run = runner({
      'opencode run --help': '  -m, --model <m>\n --dir <dir>\n --format <format>',
      'opencode --version': '1.0',
    });
    const check = checker(run, async () => (installed ? 'opencode@1' : null));
    expect((await check.checkStage('refine', stage('opencode')))[0].kind).toBe('missing-binary');
    installed = true;
    expect(await check.checkStage('refine', stage('opencode'))).toEqual([]);
  });

  it('re-reads a CLI upgraded in place and names the version now installed', async () => {
    const outputs: Record<string, string> = {
      'codex exec --help': '  -m, --model <m>\n  --output-schema <FILE>\n  --json',
      'codex --version': 'codex-cli 0.1.0',
    };
    let file = 'codex@0.1.0';
    const check = checker(runner(outputs), async () => file);
    expect((await check.checkStage('implement', stage('codex', 'high')))[0].message).toBe(
      'implement: codex codex-cli 0.1.0 does not accept -c (harness codex)',
    );
    outputs['codex exec --help'] =
      '  -m, --model <m>\n  -c, --config <k=v>\n  --output-schema <FILE>\n  --json';
    outputs['codex --version'] = 'codex-cli 0.2.0';
    file = 'codex@0.2.0';
    expect(await check.checkStage('implement', stage('codex', 'high'))).toEqual([]);
  });

  it('re-reads a CLI upgraded behind a wrapper whose file never changes', async () => {
    // A wrapper or shim on PATH (cmux, Volta, asdf) stays the same file across upgrades.
    const outputs: Record<string, string> = {
      'claude --help':
        '  --model <m>\n  --effort <level>\n  -p, --print\n  --json-schema <schema>\n  --output-format <format>\n  --verbose',
      'claude --version': '3.0.0 (Claude Code)',
    };
    const check = checker(runner(outputs), async () => '/wrapper/claude');
    expect(await check.checkStage('refine', stage('claude', 'high'))).toEqual([]);
    // The upgrade drops --effort: the next start must refuse and name the new version.
    outputs['claude --help'] =
      '  --model <m>\n  -p, --print\n  --json-schema <schema>\n  --output-format <format>\n  --verbose';
    outputs['claude --version'] = '4.0.0 (Claude Code)';
    expect(await check.checkStage('refine', stage('claude', 'high'))).toEqual([
      expect.objectContaining({
        message: 'refine: claude 4.0.0 (Claude Code) does not accept --effort (harness claude)',
      }),
    ]);
  });

  it('reports a wrapper whose CLI is not installed as missing, and passes once it is', async () => {
    const notFound = Object.assign(new Error('Error: claude not found in PATH'), {
      code: 'ENOENT',
    });
    const outputs: Record<string, string | Error> = {
      'claude --help': notFound,
      'claude --version': notFound,
    };
    const check = checker(runner(outputs), async () => '/wrapper/claude');
    expect(await check.checkStage('refine', stage('claude'))).toEqual([
      expect.objectContaining({
        kind: 'missing-binary',
        message: 'refine: "claude" is not installed or not on PATH (harness claude)',
      }),
    ]);
    outputs['claude --help'] =
      '  --model <m>\n  -p, --print\n  --json-schema <schema>\n  --output-format <format>\n  --verbose';
    outputs['claude --version'] = '2.1.284 (Claude Code)';
    expect(await check.checkStage('refine', stage('claude'))).toEqual([]);
  });

  it('re-reads help when PATH resolves to a different file reporting the same version', async () => {
    const outputs: Record<string, string> = {
      'codex exec --help': '  -m, --model <m>\n  --output-schema <FILE>\n  --json',
      'codex --version': 'codex-cli 0.144.1',
    };
    let file = '/broken/codex';
    const check = checker(runner(outputs), async () => file);
    expect(await check.checkStage('implement', stage('codex', 'high'))).toHaveLength(1);
    // A reinstall (or another PATH entry) with the same version string but a working build.
    outputs['codex exec --help'] = CODEX_HELP;
    file = '/reinstalled/codex';
    expect(await check.checkStage('implement', stage('codex', 'high'))).toEqual([]);
  });

  it('reports help it cannot read as unreadable, not as missing flags, and retries it', async () => {
    const outputs: Record<string, string | Error> = {
      'codex exec --help': new Error('EACCES'),
      'codex --version': 'codex-cli 0.144.1',
    };
    const check = checker(runner(outputs));
    expect(await check.checkStage('implement', stage('codex', 'high'))).toEqual([
      expect.objectContaining({
        kind: 'unreadable-help',
        message: 'implement: could not read "codex exec --help": EACCES (harness codex)',
      }),
    ]);
    outputs['codex exec --help'] = CODEX_HELP;
    expect(await check.checkStage('implement', stage('codex', 'high'))).toEqual([]);
  });
});

describe('help runner and binary fingerprint', () => {
  async function bin(scripts: Record<string, { body: string; mode?: number }>) {
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-help-')));
    for (const [name, { body, mode }] of Object.entries(scripts)) {
      await fs.writeFile(path.join(dir, name), `#!/bin/sh\n${body}\n`);
      await fs.chmod(path.join(dir, name), mode ?? 0o755);
    }
    return dir;
  }

  it('returns help printed with a non-zero exit, and rejects what it cannot read', async () => {
    const dir = await bin({
      helpful: { body: 'echo "  -m, --model <m>"; exit 1' },
      silent: { body: 'exit 3' },
      wrapper: { body: 'echo "Error: claude not found in PATH" >&2; exit 127' },
      slow: { body: 'exec sleep 5' },
      locked: { body: 'echo hi', mode: 0o644 },
    });
    try {
      const run = createHelpRunner(1500);
      expect(await run(path.join(dir, 'helpful'), ['--help'])).toContain('--model');
      await expect(run(path.join(dir, 'silent'), ['--help'])).rejects.toThrow(
        'exited 3 with no output',
      );
      await expect(run(path.join(dir, 'slow'), ['--help'])).rejects.toThrow(
        'timed out after 1.5 s',
      );
      await expect(run(path.join(dir, 'locked'), ['--help'])).rejects.toThrow(/^EACCES$/);
      await expect(run(path.join(dir, 'wrapper'), ['--help'])).rejects.toMatchObject({
        code: 'ENOENT',
        message: 'Error: claude not found in PATH',
      });
      await expect(run(path.join(dir, 'absent'), ['--help'])).rejects.toMatchObject({
        code: 'ENOENT',
      });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('sees an upgrade behind a real wrapper script that PATH resolves to', async () => {
    const dir = await bin({
      'claude-1.0.0': {
        body: 'case "$1" in --version) echo "1.0.0 (Claude Code)";; *) echo "  --model <m>\\n  -p, --print\\n  --json-schema <s>\\n  --output-format <f>\\n  --verbose";; esac',
      },
      'claude-2.0.0': {
        body: 'case "$1" in --version) echo "2.0.0 (Claude Code)";; *) printf "  --model <m>\\n  --effort <l>\\n  -p, --print\\n  --json-schema <s>\\n  --output-format <f>\\n  --verbose\\n";; esac',
      },
    });
    const wrapperDir = path.join(dir, 'wrapper');
    await fs.mkdir(wrapperDir);
    await fs.symlink(path.join(dir, 'claude-1.0.0'), path.join(dir, 'current'));
    await fs.writeFile(
      path.join(wrapperDir, 'claude'),
      `#!/bin/sh\nexec "${path.join(dir, 'current')}" "$@"\n`,
      { mode: 0o755 },
    );
    const originalPath = process.env.PATH;
    process.env.PATH = wrapperDir;
    try {
      const check = new HarnessCompatibilityChecker(createHelpRunner(5_000));
      const before = await defaultFingerprint('claude');
      expect((await check.checkStage('refine', stage('claude', 'high')))[0].message).toBe(
        'refine: claude 1.0.0 (Claude Code) does not accept --effort (harness claude)',
      );
      await fs.rm(path.join(dir, 'current'));
      await fs.symlink(path.join(dir, 'claude-2.0.0'), path.join(dir, 'current'));
      expect(await defaultFingerprint('claude')).toBe(before);
      expect(await check.checkStage('refine', stage('claude', 'high'))).toEqual([]);
    } finally {
      process.env.PATH = originalPath;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('fingerprints the file PATH resolves to now, and changes when it is replaced', async () => {
    const dir = await bin({});
    const originalPath = process.env.PATH;
    process.env.PATH = dir;
    try {
      expect(await defaultFingerprint('fakecli')).toBeNull();
      await fs.writeFile(path.join(dir, 'fakecli'), '#!/bin/sh\necho 1\n', { mode: 0o755 });
      const first = await defaultFingerprint('fakecli');
      expect(first).toContain(path.join(dir, 'fakecli'));
      await fs.writeFile(path.join(dir, 'fakecli'), '#!/bin/sh\necho 2.0\n');
      expect(await defaultFingerprint('fakecli')).not.toBe(first);
    } finally {
      process.env.PATH = originalPath;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
