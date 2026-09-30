import { startServer, stopOnTerminationSignals } from './server/index.js';

try {
  // The real daemon refreshes the model catalog from the installed harnesses once it listens.
  const daemon = await startServer({ modelDiscovery: {} });
  // Harness process groups do not receive the daemon's signals. A signal stops the queue run and
  // kills those groups before the database closes, then exits.
  stopOnTerminationSignals(daemon);
  console.log(`🚀 Baymax daemon listening at http://${daemon.config.host}:${daemon.config.port}`);
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
