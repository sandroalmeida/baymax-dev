import { runLiveCheck } from './verification/liveCheck.js';

// Baymax's own live check from the command line (`npm run live-check`): the same runner as the
// daemon's `POST /api/live-check`. It prints each step and the evidence folder, and exits 1 when a
// step failed. Ctrl-C, SIGTERM or a hangup (a closed terminal) stops the check, which still runs
// its evidence and cleanup steps. A second signal within a second is the same stop: npm forwards
// the signal a terminal already sent to the whole group. A later one exits at once, and the
// runner's exit hook still removes the scratch daemon and its folder.
const abort = new AbortController();
const SIGNALS: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];
let stoppedAt = 0;
const stop = (signal: NodeJS.Signals) => {
  if (abort.signal.aborted) {
    if (Date.now() - stoppedAt < 1_000) return;
    process.exit(130);
  }
  stoppedAt = Date.now();
  console.log(`${signal}: stopping the live check and cleaning up…`);
  abort.abort();
};
for (const signal of SIGNALS) process.on(signal, stop);
// After a hangup the terminal is gone: a write to it fails, and must not end the cleanup.
for (const stream of [process.stdout, process.stderr]) stream.on('error', () => undefined);
try {
  const result = await runLiveCheck({
    signal: abort.signal,
    onStep: (step) =>
      console.log(`${step.ok ? 'ok  ' : 'FAIL'} ${step.name.padEnd(8)} ${step.message}`),
  });
  console.log(
    result.state === 'passed'
      ? `Live check passed.`
      : `Live check failed at the ${result.failedStep} step.`,
  );
  console.log(`Evidence: ${result.evidenceDir}`);
  process.exitCode = result.state === 'passed' ? 0 : 1;
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  for (const signal of SIGNALS) process.off(signal, stop);
}
