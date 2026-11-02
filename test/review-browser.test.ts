import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { runReviewPhase } from '../src/orchestrator/phases/review.js';
import {
  ReviewBrowserError,
  browserCommand,
  browserSeatbelt,
  startReviewBrowser,
  type ReviewBrowser,
} from '../src/orchestrator/phases/reviewBrowser.js';
import {
  UNATTENDED_RUN_LABEL,
  withUnattendedRun,
} from '../src/orchestrator/phases/unattendedRun.js';
import { isProcessAlive } from '../src/supervisor/cancellation.js';
import type { HarnessAdapter, HarnessExecutionResult } from '../src/supervisor/types.js';
import type { PipelineStageConfig } from '../src/db/types.js';

const FAKE_BROWSER = path.resolve('test/helpers/fakeBrowser.mjs');
const REVIEW_STAGE: PipelineStageConfig = {
  harness: 'codex',
  model: 'gpt-6.1-sol',
  sandbox: 'workspace-write',
  browserEndpoint: true,
};

describe('the browser a review stage opts into', () => {
  let directory: string;
  let taskFilePath: string;

  beforeEach(async () => {
    directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-rb-test-')));
    taskFilePath = path.join(directory, 'task.html');
    await fs.writeFile(
      taskFilePath,
      '<main><span><b>Status</b> <span class="badge">In Review</span></span></main>',
    );
  });
  afterEach(() => fs.rm(directory, { recursive: true, force: true }));

  const record = () => path.join(directory, 'stopped');
  const fake =
    (mode = 'serve') =>
    (runDirectory: string) => ({
      command: process.execPath,
      args: [FAKE_BROWSER, path.join(runDirectory, 'profile'), record(), mode],
    });

  describe('its lifecycle', () => {
    it('returns a loopback endpoint that answers, on the port the browser picked', async () => {
      const browser = await startReviewBrowser({
        workingDirectory: directory,
        command: fake(),
      });
      try {
        expect(browser.endpoint).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
        expect((await fetch(`${browser.endpoint}/json/version`)).ok).toBe(true);
      } finally {
        await browser.stop();
      }
    });

    it('stops the process and removes the profile, and a second stop does nothing', async () => {
      let runDirectory = '';
      const browser = await startReviewBrowser({
        workingDirectory: directory,
        command: (run) => {
          runDirectory = run;
          return fake()(run);
        },
      });
      const pid = Number(readFileSync(`${record()}.pid`, 'utf8'));
      expect(isProcessAlive(pid)).toBe(true);
      expect(existsSync(runDirectory)).toBe(true);

      await browser.stop();
      await browser.stop();

      expect(isProcessAlive(pid)).toBe(false);
      expect(existsSync(runDirectory)).toBe(false);
      expect(existsSync(record())).toBe(true);
    });

    it('says why, and leaves nothing behind, when the browser dies at launch', async () => {
      let runDirectory = '';
      const start = startReviewBrowser({
        workingDirectory: directory,
        command: (run) => {
          runDirectory = run;
          return fake('die')(run);
        },
      });
      await expect(start).rejects.toBeInstanceOf(ReviewBrowserError);
      await expect(start).rejects.toThrow('fake browser refused to start');
      expect(existsSync(runDirectory)).toBe(false);
    });

    it('gives up on a browser that never opens its endpoint, and stops it', async () => {
      let runDirectory = '';
      await expect(
        startReviewBrowser({
          workingDirectory: directory,
          startTimeoutMs: 400,
          command: (run) => {
            runDirectory = run;
            return fake('silent')(run);
          },
        }),
      ).rejects.toThrow('did not answer in time');
      expect(existsSync(record())).toBe(true);
      expect(existsSync(runDirectory)).toBe(false);
    });

    it('reports a command that cannot be run', async () => {
      await expect(
        startReviewBrowser({
          workingDirectory: directory,
          command: () => ({ command: path.join(directory, 'no-such-browser'), args: [] }),
        }),
      ).rejects.toBeInstanceOf(ReviewBrowserError);
    });

    it('passes the browser none of the daemon credentials', async () => {
      process.env.BAYMAX_TEST_SECRET = 'do-not-pass';
      const script = path.join(directory, 'env.mjs');
      await fs.writeFile(
        script,
        `import fs from 'node:fs';
         fs.writeFileSync(${JSON.stringify(record())}, JSON.stringify(process.env));
         process.exit(1);`,
      );
      await startReviewBrowser({
        workingDirectory: directory,
        command: () => ({ command: process.execPath, args: [script] }),
      }).catch(() => undefined);
      delete process.env.BAYMAX_TEST_SECRET;
      const env = JSON.parse(readFileSync(record(), 'utf8')) as Record<string, string>;
      expect(env.BAYMAX_TEST_SECRET).toBeUndefined();
      expect(
        Object.keys(env)
          .filter((key) => key !== '__CF_USER_TEXT_ENCODING')
          .sort(),
      ).toEqual(['PATH', 'TMPDIR']);
    });
  });

  describe('its command', () => {
    const command = browserCommand({
      chrome: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      runDirectory: '/private/tmp/run',
      userTempDirectory: '/private/var/folders/x/T',
      homeDirectory: '/Users/owner',
      readable: ['/Users/owner/repo', '/Users/owner/reference'],
    });

    it('turns Chrome’s own sandbox off only inside the seatbelt that replaces it', () => {
      expect(command.command).toBe('/usr/bin/sandbox-exec');
      expect(command.args[0]).toBe('-p');
      expect(command.args).toContain('--no-sandbox');
      expect(command.args.indexOf('-p')).toBeLessThan(command.args.indexOf('--no-sandbox'));
    });

    it('binds loopback on a port the browser picks, with a fresh profile in the run folder', () => {
      expect(command.args).toContain('--headless');
      expect(command.args).toContain('--remote-debugging-address=127.0.0.1');
      expect(command.args).toContain('--remote-debugging-port=0');
      expect(command.args).toContain('--user-data-dir=/private/tmp/run/profile');
      expect(command.args.some((arg) => arg.startsWith('--remote-allow-origins'))).toBe(false);
    });

    it('lets Chrome read the repository and its references, and no more of the home folder', () => {
      expect(command.args).toContain('-DHOME=/Users/owner');
      expect(command.args).toContain('-DREAD_0=/Users/owner/repo');
      expect(command.args).toContain('-DREAD_1=/Users/owner/reference');
      const seatbelt = browserSeatbelt(2);
      expect(seatbelt).toContain('(deny file-read* (subpath (param "HOME")))');
      expect(seatbelt).toContain('(allow file-read* (subpath (param "READ_1")))');
      expect(seatbelt).not.toContain('READ_2');
      // The last matching rule wins, so the allowances must come after the denial.
      expect(seatbelt.indexOf('deny file-read*')).toBeLessThan(seatbelt.indexOf('READ_0'));
    });

    it('limits writes to its temporary folders and the network to loopback', () => {
      const seatbelt = browserSeatbelt(1);
      expect(seatbelt).toContain(
        '(deny file-write* (require-not (require-any (subpath (param "RUN")) (subpath (param "USER_TEMP")))))',
      );
      expect(seatbelt.indexOf('(deny network-outbound (remote ip "*:*"))')).toBeLessThan(
        seatbelt.indexOf('(allow network-outbound (remote ip "localhost:*"))'),
      );
    });
  });

  describe('in the review prompt', () => {
    const OFF_RULE = 'use a headless browser from a shell command';

    it('leaves a stage that did not opt in exactly as it was', () => {
      expect(withUnattendedRun('/review-report a.html', undefined)).toBe(
        withUnattendedRun('/review-report a.html'),
      );
      expect(withUnattendedRun('/review-report a.html')).not.toContain('CDP');
    });

    it('names the endpoint in place of the launch rule, and keeps the environment-limit rules', () => {
      const rules = withUnattendedRun('/review-report a.html', {
        endpoint: 'http://127.0.0.1:9333',
      });
      expect(rules).toContain("connectOverCDP('http://127.0.0.1:9333')");
      expect(rules).not.toContain(OFF_RULE);
      expect(rules).toContain('an endpoint you cannot reach is an environment limit');
      expect(rules).toContain('verification "could-not-run" and "questions" empty');
    });

    it('tells the agent why there is no browser, and calls a stopped check a limit', () => {
      const rules = withUnattendedRun('/review-report a.html', { unavailable: 'no Chrome here' });
      expect(rules).toContain('it could not start: no Chrome here');
      expect(rules).toContain('that is an environment limit');
      expect(rules).toContain(OFF_RULE);
      expect(rules).not.toContain('CDP');
    });
  });

  describe('in the review phase', () => {
    const adapterThat = (
      run: (prompt: string) => Promise<HarnessExecutionResult>,
    ): HarnessAdapter => ({ kind: 'codex', name: 'test harness', execute: run });
    const passed = async () => ({ exitCode: 0, stdout: '', stderr: '', durationMs: 1 });

    /** A browser that counts its stops, and is checked to be up while the harness runs. */
    const trackedBrowser = () => {
      const state = { stops: 0, starts: 0, optionsSeen: undefined as unknown };
      const browser: ReviewBrowser = {
        endpoint: 'http://127.0.0.1:9333',
        stop: async () => {
          state.stops += 1;
        },
      };
      const startBrowser = (async (options: unknown) => {
        state.starts += 1;
        state.optionsSeen = options;
        return browser;
      }) as typeof startReviewBrowser;
      return { state, startBrowser };
    };

    it('starts nothing for a stage that left the setting off', async () => {
      const { state, startBrowser } = trackedBrowser();
      let sent = '';
      await runReviewPhase({
        taskFilePath,
        workingDirectory: directory,
        stageConfig: { ...REVIEW_STAGE, browserEndpoint: undefined },
        startBrowser,
        adapter: adapterThat(async (prompt) => {
          sent = prompt;
          return passed();
        }),
      });
      expect(state.starts).toBe(0);
      expect(sent).toContain(UNATTENDED_RUN_LABEL);
      expect(sent).not.toContain('CDP');
    });

    it.each([
      ['claude', 'auto'],
      ['codex', 'read-only'],
      ['codex', 'danger-full-access'],
    ])('starts nothing for a copied stage on %s %s', async (harness, sandbox) => {
      const { state, startBrowser } = trackedBrowser();
      await runReviewPhase({
        taskFilePath,
        workingDirectory: directory,
        stageConfig: { ...REVIEW_STAGE, harness, sandbox },
        startBrowser,
        adapter: adapterThat(passed),
      });
      expect(state.starts).toBe(0);
    });

    it('starts nothing for a review that halts before its harness', async () => {
      const { state, startBrowser } = trackedBrowser();
      await runReviewPhase({
        taskFilePath: path.join(directory, 'missing.html'),
        workingDirectory: directory,
        stageConfig: REVIEW_STAGE,
        startBrowser,
        adapter: adapterThat(passed),
      });
      expect(state.starts).toBe(0);
    });

    it('sends the endpoint, gives the browser the repositories, and stops it after the run', async () => {
      const { state, startBrowser } = trackedBrowser();
      let sent = '';
      let stopsDuringRun = -1;
      await runReviewPhase({
        taskFilePath,
        workingDirectory: directory,
        referenceRepositories: ['/repos/reference'],
        stageConfig: REVIEW_STAGE,
        startBrowser,
        adapter: adapterThat(async (prompt) => {
          sent = prompt;
          stopsDuringRun = state.stops;
          return passed();
        }),
      });
      expect(sent).toContain('http://127.0.0.1:9333');
      expect(stopsDuringRun).toBe(0);
      expect(state.stops).toBe(1);
      expect(state.optionsSeen).toEqual({
        workingDirectory: directory,
        referenceRepositories: ['/repos/reference'],
      });
    });

    it.each<[string, () => Promise<HarnessExecutionResult>]>([
      [
        'a timed-out run',
        async () => ({ exitCode: 0, stdout: '', stderr: '', durationMs: 1, timedOut: true }),
      ],
      ['a failed run', async () => ({ exitCode: 1, stdout: '', stderr: 'x', durationMs: 1 })],
      [
        'a run killed by an abort',
        async () => ({ exitCode: 137, stdout: '', stderr: '', durationMs: 1, signal: 'SIGKILL' }),
      ],
      [
        'a harness that throws',
        async () => {
          throw new Error('the harness died');
        },
      ],
    ])('stops the browser after %s', async (_name, execute) => {
      const { state, startBrowser } = trackedBrowser();
      const result = await runReviewPhase({
        taskFilePath,
        workingDirectory: directory,
        stageConfig: REVIEW_STAGE,
        startBrowser,
        adapter: adapterThat(execute),
      });
      expect(result.shouldHalt).toBe(true);
      expect(state.stops).toBe(1);
    });

    it('keeps the phase result when the browser cannot be stopped cleanly', async () => {
      const said: string[] = [];
      const result = await runReviewPhase({
        taskFilePath,
        workingDirectory: directory,
        stageConfig: REVIEW_STAGE,
        onStderrChunk: (chunk) => said.push(chunk),
        startBrowser: (async () => ({
          endpoint: 'http://127.0.0.1:9333',
          stop: () => Promise.reject(new Error('profile is busy')),
        })) as typeof startReviewBrowser,
        adapter: adapterThat(async () => ({
          exitCode: 2,
          stdout: '',
          stderr: 'boom',
          durationMs: 1,
        })),
      });
      expect(result.exitCode).toBe(2);
      expect(said.join('')).toContain('did not stop cleanly: Error: profile is busy');
    });

    it('runs the review without a browser that cannot start, and tells the agent and the owner', async () => {
      const said: string[] = [];
      let sent = '';
      await runReviewPhase({
        taskFilePath,
        workingDirectory: directory,
        stageConfig: REVIEW_STAGE,
        onStderrChunk: (chunk) => said.push(chunk),
        startBrowser: (async () => {
          throw new ReviewBrowserError(
            'no Google Chrome or Chromium is installed in /Applications',
          );
        }) as typeof startReviewBrowser,
        adapter: adapterThat(async (prompt) => {
          sent = prompt;
          return passed();
        }),
      });
      expect(sent).toContain('it could not start: no Google Chrome or Chromium is installed');
      expect(said.join('')).toContain('review browser did not start: no Google Chrome');
    });

    it('halts ENVIRONMENT_LIMIT when the agent reports it could not reach the browser', async () => {
      const { state, startBrowser } = trackedBrowser();
      const dataDirectory = path.join(directory, 'data');
      const repository = path.join(directory, 'repository');
      await fs.mkdir(repository);
      const result = await runReviewPhase({
        taskFilePath,
        workingDirectory: repository,
        stageConfig: REVIEW_STAGE,
        startBrowser,
        outcomeSchemaDir: dataDirectory,
        adapter: {
          kind: 'codex',
          name: 'test harness',
          outputSchemaAs: 'file',
          execute: async () => ({
            exitCode: 0,
            stdout: '',
            stderr: '',
            durationMs: 1,
            structuredOutput: {
              outcome: 'needs_owner_decision',
              summary: 'The browser check could not run: connect ECONNREFUSED 127.0.0.1:9333',
              questions: [],
              verification: 'could-not-run',
            },
          }),
        },
      });
      expect(result.haltReason).toBe('ENVIRONMENT_LIMIT');
      expect(result.error).toContain('ECONNREFUSED');
      expect(state.stops).toBe(1);
    });
  });

  // The security claim itself: skipped where there is no Chrome to confine.
  const chromeInstalled =
    process.platform === 'darwin' &&
    existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');

  describe.skipIf(!chromeInstalled)('real Chrome under its seatbelt', () => {
    type Cdp = {
      send: (
        method: string,
        params?: object,
        sessionId?: string,
      ) => Promise<{ result?: Record<string, unknown>; error?: unknown }>;
      close: () => void;
    };
    const connect = async (endpoint: string): Promise<Cdp> => {
      const version = (await (await fetch(`${endpoint}/json/version`)).json()) as {
        webSocketDebuggerUrl: string;
      };
      const socket = new WebSocket(version.webSocketDebuggerUrl);
      await new Promise((resolve, reject) => {
        socket.onopen = resolve;
        socket.onerror = reject;
      });
      let id = 0;
      const waiting = new Map<number, (message: never) => void>();
      socket.onmessage = (event) => {
        const message = JSON.parse(String(event.data)) as { id?: number };
        if (message.id) waiting.get(message.id)?.(message as never);
      };
      return {
        send: (method, params = {}, sessionId) =>
          new Promise((resolve) => {
            id += 1;
            waiting.set(id, resolve);
            socket.send(JSON.stringify({ id, method, params, sessionId }));
          }),
        close: () => socket.close(),
      };
    };

    it('loads a localhost page, but no download, home file or outside address gets through', async () => {
      const server = http.createServer((request, response) => {
        if (request.url === '/file') {
          response.writeHead(200, {
            'content-disposition': 'attachment; filename="escaped.txt"',
            'content-type': 'application/octet-stream',
          });
          response.end('written by the browser\n');
          return;
        }
        response.writeHead(200, { 'content-type': 'text/html' });
        response.end('<title>probe page</title><a id="a" href="/file" download>x</a>');
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as AddressInfo;
      // In the home folder: the per-user temp folder, where this test's directory is, stays writable.
      const outside = await fs.mkdtemp(path.join(os.homedir(), '.baymax-browser-probe-'));
      await fs.writeFile(path.join(directory, 'inside.html'), '<title>inside</title>');
      const secret = path.join(outside, 'secret.txt');
      await fs.writeFile(secret, 'home secret');

      const browser = await startReviewBrowser({ workingDirectory: directory });
      const cdp = await connect(browser.endpoint);
      const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
      try {
        const allowed = await cdp.send('Browser.setDownloadBehavior', {
          behavior: 'allow',
          downloadPath: outside,
        });
        // Chrome accepts the call; the limit is on the process, so nothing lands.
        expect(allowed.error).toBeUndefined();
        const target = await cdp.send('Target.createTarget', {
          url: `http://127.0.0.1:${port}/`,
        });
        const attached = await cdp.send('Target.attachToTarget', {
          targetId: target.result?.targetId,
          flatten: true,
        });
        const session = attached.result?.sessionId as string;
        const evaluate = async (expression: string) => {
          const answer = await cdp.send('Runtime.evaluate', { expression }, session);
          return (answer.result?.result as { value?: unknown })?.value;
        };
        await expect.poll(() => evaluate('document.title'), { timeout: 10_000 }).toBe('probe page');

        await evaluate('document.getElementById("a").click()');
        await wait(1500);
        expect(await fs.readdir(outside)).toEqual(['secret.txt']);

        const navigate = async (url: string) => {
          const answer = await cdp.send('Page.navigate', { url }, session);
          return answer.result?.errorText;
        };
        expect(await navigate('https://example.com/')).toBe('net::ERR_ACCESS_DENIED');
        expect(await navigate('http://1.1.1.1/')).toBe('net::ERR_ACCESS_DENIED');
        expect(await navigate(`file://${secret}`)).toBe('net::ERR_ACCESS_DENIED');
        expect(await navigate(`file://${path.join(directory, 'inside.html')}`)).toBeUndefined();
      } finally {
        cdp.close();
        await browser.stop();
        await fs.rm(outside, { recursive: true, force: true });
        server.close();
      }
      await expect(fetch(`${browser.endpoint}/json/version`)).rejects.toThrow();
    }, 40_000);
  });
});
