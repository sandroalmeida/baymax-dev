import { startServer, stopOnTerminationSignals } from './server/index.js';

try {
  const daemon = await startServer();
  // Harness process groups do not receive the daemon's signals. A signal stops the queue run and
  // kills those groups before the database closes, then exits.
  stopOnTerminationSignals(daemon);
  console.log(`🚀 Baymax daemon listening at http://${daemon.config.host}:${daemon.config.port}`);
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
