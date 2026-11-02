import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { cancelProcess } from '../../supervisor/cancellation.js';

const CHROME_EXECUTABLES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
];
const SANDBOX_EXEC = '/usr/bin/sandbox-exec';
const START_TIMEOUT_MS = 20_000;
const STOP_GRACE_MS = 2_000;
const STDERR_TAIL_CHARS = 400;

/**
 * What Chrome may do. A CDP client can point `Browser.setDownloadBehavior` at any path and open any
 * URL, and CDP has no permission of its own to narrow, so the limit is on the process: Chrome and
 * every helper run under this seatbelt, whatever a client asks of them. Measured on Chrome 156:
 * a download into any other folder does not land, `file://` under the home folder is refused, and
 * a non-loopback address fails with ERR_ACCESS_DENIED, by name or by IP.
 *
 * Writes stay in the run's own folder and the per-user temp folder, where Chrome keeps its
 * singleton socket whatever TMPDIR says; a `workspace-write` agent can write there already.
 */
export function browserSeatbelt(readableCount: number): string {
  return [
    '(version 1)',
    '(allow default)',
    '(deny file-write* (require-not (require-any (subpath (param "RUN")) (subpath (param "USER_TEMP")))))',
    '(allow file-write-data (literal "/dev/null") (literal "/dev/dtracehelper"))',
    '(deny file-read* (subpath (param "HOME")))',
    '(allow file-read-metadata (subpath (param "HOME")))',
    ...Array.from({ length: readableCount }, (_, index) => {
      return `(allow file-read* (subpath (param "READ_${index}")))`;
    }),
    '(deny network-outbound (remote ip "*:*"))',
    '(allow network-outbound (remote ip "localhost:*"))',
  ].join('\n');
}

export interface BrowserCommandInput {
  chrome: string;
  /** The run's own folder; the profile is inside it. */
  runDirectory: string;
  userTempDirectory: string;
  homeDirectory: string;
  /** What Chrome may read under the home folder: the repository and its references. */
  readable: readonly string[];
}

/**
 * The command that starts Chrome. `--no-sandbox` turns off Chrome's own sandbox, which cannot start
 * inside another seatbelt (`sandbox initialization failed`). It is safe only with the seatbelt
 * around it, so the two are built together here. `--use-mock-keychain` is required as well: with
 * the home folder unreadable, Chrome otherwise stalls waiting for its keychain and loads no page.
 */
export function browserCommand(input: BrowserCommandInput): { command: string; args: string[] } {
  return {
    command: SANDBOX_EXEC,
    args: [
      '-p',
      browserSeatbelt(input.readable.length),
      `-DRUN=${input.runDirectory}`,
      `-DUSER_TEMP=${input.userTempDirectory}`,
      `-DHOME=${input.homeDirectory}`,
      ...input.readable.map((directory, index) => `-DREAD_${index}=${directory}`),
      input.chrome,
      '--headless',
      '--no-sandbox',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-breakpad',
      '--disable-crash-reporter',
      '--use-mock-keychain',
      '--password-store=basic',
      '--remote-debugging-address=127.0.0.1',
      '--remote-debugging-port=0',
      `--user-data-dir=${profileDirectory(input.runDirectory)}`,
      'about:blank',
    ],
  };
}

const profileDirectory = (runDirectory: string) => path.join(runDirectory, 'profile');

/** The browser could not be started; the message says why, for the agent and the owner. */
export class ReviewBrowserError extends Error {}

export interface ReviewBrowser {
  /** Where a CDP client connects, as `http://127.0.0.1:<port>`. */
  endpoint: string;
  /** Stops the browser and removes its profile. Safe to call more than once. */
  stop(): Promise<void>;
}

export interface ReviewBrowserOptions {
  workingDirectory: string;
  referenceRepositories?: readonly string[];
  startTimeoutMs?: number;
  /** Replaces the command, for a test; the run folder holds the profile it must write to. */
  command?: (runDirectory: string) => { command: string; args: string[] };
}

async function findChrome(): Promise<string> {
  for (const chrome of CHROME_EXECUTABLES) {
    if (
      await fs.access(chrome).then(
        () => true,
        () => false,
      )
    ) {
      return chrome;
    }
  }
  throw new ReviewBrowserError('no Google Chrome or Chromium is installed in /Applications');
}

/** The real command, or why this machine cannot run the browser under its limits. */
async function confinedCommand(
  runDirectory: string,
  options: ReviewBrowserOptions,
): Promise<{ command: string; args: string[] }> {
  // Without the seatbelt Chrome would write and connect anywhere, so there is no unconfined route.
  if (process.platform !== 'darwin') {
    throw new ReviewBrowserError(`its confinement needs macOS, not ${process.platform}`);
  }
  await fs.access(SANDBOX_EXEC).catch(() => {
    throw new ReviewBrowserError(`its confinement needs ${SANDBOX_EXEC}, which is missing`);
  });
  const chrome = await findChrome();
  const userTemp = execFileSync('getconf', ['DARWIN_USER_TEMP_DIR'], { encoding: 'utf8' }).trim();
  return browserCommand({
    chrome,
    runDirectory,
    userTempDirectory: await fs.realpath(userTemp),
    homeDirectory: await fs.realpath(os.homedir()),
    readable: await Promise.all(
      [options.workingDirectory, ...(options.referenceRepositories ?? [])].map((directory) =>
        fs.realpath(directory),
      ),
    ),
  });
}

/** The port Chrome wrote to its profile, once it has; `0` asks it to pick one that is free. */
async function readDebuggingPort(runDirectory: string): Promise<number | null> {
  const file = path.join(profileDirectory(runDirectory), 'DevToolsActivePort');
  const content = await fs.readFile(file, 'utf8').catch(() => '');
  const port = Number.parseInt(content.split('\n')[0] ?? '', 10);
  return Number.isInteger(port) && port > 0 ? port : null;
}

/**
 * Starts a confined headless Chrome with a fresh profile, and returns once its CDP endpoint answers.
 * Throws `ReviewBrowserError` when it cannot, leaving no process or folder behind.
 */
export async function startReviewBrowser(options: ReviewBrowserOptions): Promise<ReviewBrowser> {
  const runDirectory = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-browser-')),
  );
  const removeRunDirectory = () =>
    fs.rm(runDirectory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

  let launch: { command: string; args: string[] };
  try {
    launch = options.command
      ? options.command(runDirectory)
      : await confinedCommand(runDirectory, options);
  } catch (error) {
    await removeRunDirectory();
    if (error instanceof ReviewBrowserError) throw error;
    throw new ReviewBrowserError(error instanceof Error ? error.message : String(error));
  }

  // Its own process group, so that stopping it reaches every helper. The daemon's environment holds
  // the owner's credentials, and nothing in the browser needs them.
  const child = spawn(launch.command, launch.args, {
    detached: true,
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { TMPDIR: `${runDirectory}/`, PATH: '/usr/bin:/bin' },
  });

  let stopping: Promise<void> | undefined;
  const stop = () => {
    stopping ??= (async () => {
      await cancelProcess(child, { signal: 'SIGTERM', gracePeriodMs: STOP_GRACE_MS });
      await removeRunDirectory();
    })();
    return stopping;
  };

  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString()).slice(-STDERR_TAIL_CHARS);
  });
  let gone: string | null = null;
  child.once('error', (error) => {
    gone = `it could not be started: ${error.message}`;
  });
  child.once('exit', (code, signal) => {
    gone ??= `it exited with ${signal ?? code} before opening its endpoint: ${stderr.trim()}`;
  });

  const deadline = Date.now() + (options.startTimeoutMs ?? START_TIMEOUT_MS);
  try {
    for (;;) {
      if (gone) throw new ReviewBrowserError(gone);
      const port = await readDebuggingPort(runDirectory);
      if (port) {
        const endpoint = `http://127.0.0.1:${port}`;
        const answered = await fetch(`${endpoint}/json/version`).then(
          (response) => response.ok,
          () => false,
        );
        if (answered) return { endpoint, stop };
      }
      if (Date.now() >= deadline) {
        throw new ReviewBrowserError('its endpoint did not answer in time');
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  } catch (error) {
    await stop();
    throw error;
  }
}
