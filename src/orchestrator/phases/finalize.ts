import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { matchPathPattern, parsePorcelainStatus } from '../../catalog/cleanliness.js';
import { execGit, findGitRoot } from '../../catalog/git.js';
import { requireRepositoryDirectory } from '../repository.js';
import type {
  FinalizeTestExecutionOutput,
  FinalizeVerificationOptions,
  FinalizeVerificationResult,
} from '../types.js';

/**
 * Standard forbidden patterns: sensitive credentials, private keys, and transient binary debris.
 */
export const DEFAULT_FORBIDDEN_PATTERNS: (string | RegExp)[] = [
  // Sensitive secrets, keys, and credentials
  /(^|\/)\.env(\..+)?$/i,
  /\.pem$/i,
  /\.key$/i,
  /\.secret$/i,
  /(^|\/)credentials\.json$/i,
  /(^|\/)id_rsa(\..+)?$/i,
  /(^|\/)id_ed25519(\..+)?$/i,
  // Transient OS / IDE artifacts and binary packages
  /(^|\/)\.DS_Store$/i,
  /(^|\/)Thumbs\.db$/i,
  /(^|\/)node_modules\//i,
  /\.exe$/i,
  /\.bin$/i,
  /\.dmg$/i,
  /\.tar\.gz$/i,
];

/**
 * Checks whether a repository-relative path matches any forbidden pattern.
 */
export function isForbiddenPath(
  filePath: string,
  patterns: (string | RegExp)[] = DEFAULT_FORBIDDEN_PATTERNS,
): boolean {
  const normalized = filePath.replace(/\\/g, '/').replace(/^\/+/, '');
  for (const pattern of patterns) {
    if (pattern instanceof RegExp) {
      if (pattern.test(normalized)) {
        return true;
      }
    } else {
      const normalizedPattern = pattern.replace(/\\/g, '/').replace(/^\/+/, '');
      if (
        normalized === normalizedPattern ||
        normalized.endsWith(`/${normalizedPattern}`) ||
        (normalizedPattern.endsWith('/') && normalized.startsWith(normalizedPattern)) ||
        matchPathPattern(normalized, pattern)
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Infers the expected companion PR writeup path from a task HTML file path.
 * E.g., `docs/tasks/m3/m3.4-.../task-finalize-handler-working-tree-verifier.html`
 *   -> `docs/pr-writeups/finalize-handler-working-tree-verifier-pr-writeup.html`
 */
export function resolveCompanionWriteupPath(taskFilePath: string, repoRoot: string = ''): string {
  const filename = path.basename(taskFilePath);
  const slug = filename.replace(/\.html$/, '').replace(/^(task|bug|feature)-/, '');

  const writeupFilename = `${slug}-pr-writeup.html`;
  const baseDocs = repoRoot ? path.resolve(repoRoot, 'docs') : 'docs';
  return path.join(baseDocs, 'pr-writeups', writeupFilename);
}

/**
 * Runs a verification shell/exec command (e.g., test suite or lint) and captures output.
 */
async function executeVerificationCommand(
  command: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  env?: NodeJS.ProcessEnv,
): Promise<FinalizeTestExecutionOutput> {
  const startTime = Date.now();

  return new Promise<FinalizeTestExecutionOutput>((resolve) => {
    let stdoutData = '';
    let stderrData = '';
    let timedOut = false;

    // Use shell execution if command contains spaces or operators
    // Run in its own process group so a timeout also reaches grandchildren (e.g. dash forks
    // `sh -c "npm test"` children that would otherwise keep stdout open after the shell dies).
    const isShellCommand = command.includes(' ') || args.length === 0;
    const child = isShellCommand
      ? spawn(command, {
          cwd,
          shell: true,
          detached: true,
          env: { ...process.env, ...env },
        })
      : spawn(command, args, {
          cwd,
          detached: true,
          env: { ...process.env, ...env },
        });

    const signalGroup = (signal: NodeJS.Signals) => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, signal);
      } catch {
        // The group is already gone.
      }
    };

    let killTimer: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      signalGroup('SIGTERM');
      // `close` clears this timer; if output is still open a second later, force the group down.
      killTimer = setTimeout(() => signalGroup('SIGKILL'), 1000);
    }, timeoutMs);

    child.stdout?.on('data', (chunk) => {
      stdoutData += chunk.toString();
    });

    child.stderr?.on('data', (chunk) => {
      stderrData += chunk.toString();
    });

    child.on('close', (code, signal) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      const durationMs = Date.now() - startTime;
      const exitCode = timedOut ? -1 : (code ?? (signal ? 1 : 0));
      resolve({
        command,
        args,
        exitCode,
        stdout: stdoutData,
        stderr: stderrData + (timedOut ? `\nCommand timed out after ${timeoutMs}ms` : ''),
        durationMs,
      });
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      const durationMs = Date.now() - startTime;
      resolve({
        command,
        args,
        exitCode: 1,
        stdout: stdoutData,
        stderr: stderrData + `\nExecution error: ${err.message}`,
        durationMs,
      });
    });
  });
}

/**
 * Finalize phase handler verifying working-tree diff against task specification:
 * - Catalogs all modified, staged, and untracked files
 * - Rejects commits if sensitive secrets or transient binary artifacts are present
 * - Validates presence of task specification and companion writeup
 * - Runs optional automated verification commands (e.g. npm test)
 */
export async function runFinalizeVerification(
  options: FinalizeVerificationOptions,
): Promise<FinalizeVerificationResult> {
  const startTime = Date.now();
  const workingDirectory = requireRepositoryDirectory(options.workingDirectory ?? options.repoRoot);

  // 1. Locate repository root
  let repoRoot = options.repoRoot;
  if (!repoRoot) {
    try {
      repoRoot = await findGitRoot(workingDirectory);
    } catch {
      repoRoot = workingDirectory;
    }
  }

  // 2. Query git status for modified, staged, and untracked files
  let modifiedFiles: string[];
  try {
    const { stdout } = await execGit(['status', '--porcelain=v1', '-uall'], {
      cwd: workingDirectory,
    });
    const statuses = parsePorcelainStatus(stdout, repoRoot);
    modifiedFiles = statuses.map((s) => s.path);
  } catch (err) {
    const durationMs = Date.now() - startTime;
    return {
      success: false,
      shouldHalt: true,
      haltReason: 'GIT_STATUS_FAILED',
      message: `Failed to inspect git status: ${err instanceof Error ? err.message : String(err)}`,
      modifiedFiles: [],
      forbiddenFiles: [],
      missingFiles: [],
      durationMs,
    };
  }

  // 3. Scan modified files for forbidden credentials or binary junk
  const forbiddenPatterns = options.forbiddenPatterns ?? DEFAULT_FORBIDDEN_PATTERNS;
  const forbiddenFiles: string[] = [];
  for (const filePath of modifiedFiles) {
    if (isForbiddenPath(filePath, forbiddenPatterns)) {
      forbiddenFiles.push(filePath);
    }
  }

  if (forbiddenFiles.length > 0) {
    const durationMs = Date.now() - startTime;
    return {
      success: false,
      shouldHalt: true,
      haltReason: 'FORBIDDEN_FILES_DETECTED',
      message: `Forbidden files detected in working tree: ${forbiddenFiles.join(', ')}`,
      modifiedFiles,
      forbiddenFiles,
      missingFiles: [],
      durationMs,
    };
  }

  // 4. Validate presence of target task document and companion PR writeup
  const missingFiles: string[] = [];
  const resolvedTaskPath = path.isAbsolute(options.taskFilePath)
    ? options.taskFilePath
    : path.resolve(repoRoot, options.taskFilePath);

  try {
    await fs.access(resolvedTaskPath);
  } catch {
    missingFiles.push(options.taskFilePath);
  }

  const expectedWriteup =
    options.writeupFilePath ?? resolveCompanionWriteupPath(options.taskFilePath, repoRoot);
  const resolvedWriteupPath = path.isAbsolute(expectedWriteup)
    ? expectedWriteup
    : path.resolve(repoRoot, expectedWriteup);

  try {
    await fs.access(resolvedWriteupPath);
  } catch {
    missingFiles.push(expectedWriteup);
  }

  if (missingFiles.length > 0) {
    const durationMs = Date.now() - startTime;
    return {
      success: false,
      shouldHalt: true,
      haltReason: 'MISSING_TASK_SPEC',
      message: `Required task specification files missing: ${missingFiles.join(', ')}`,
      modifiedFiles,
      forbiddenFiles: [],
      missingFiles,
      durationMs,
    };
  }

  // 5. Execute verification command if requested
  // Only an explicit caller option may run a shell command; pipeline parameters never can.
  const verifyCommand = options.verifyCommand;

  let testOutput: FinalizeTestExecutionOutput | undefined;

  if (verifyCommand && !options.skipVerifyTest) {
    const timeoutMs = options.verifyTimeoutMs ?? 60000;
    const args = options.verifyArgs ?? [];

    testOutput = await executeVerificationCommand(
      verifyCommand,
      args,
      workingDirectory,
      timeoutMs,
      options.env,
    );

    if (testOutput.exitCode !== 0) {
      const durationMs = Date.now() - startTime;
      return {
        success: false,
        shouldHalt: true,
        haltReason: 'VERIFICATION_TEST_FAILED',
        message: `Verification test command failed with exit code ${testOutput.exitCode}: ${testOutput.stderr || testOutput.stdout}`,
        modifiedFiles,
        forbiddenFiles: [],
        missingFiles: [],
        testOutput,
        durationMs,
      };
    }
  }

  const durationMs = Date.now() - startTime;
  return {
    success: true,
    shouldHalt: false,
    message: 'Working tree and task specifications verified successfully.',
    modifiedFiles,
    forbiddenFiles: [],
    missingFiles: [],
    testOutput,
    durationMs,
  };
}

export {
  executeAtomicCommitAndPush,
  formatTaskCommitMessage,
  executeAtomicCommitAndPush as runAtomicCommitAndPush,
} from '../gitCommit.js';

export {
  mutatePostPushDone,
  mutatePostPushDone as runPostPushDoneBadgeMutation,
} from '../doneMutator.js';
