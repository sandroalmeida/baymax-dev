import { startServer } from './server/index.js';
import { exitOnTerminationSignals } from './supervisor/supervisor.js';

// Harness process groups do not receive the daemon's signals; exit so their cleanup runs.
exitOnTerminationSignals();

try {
  const daemon = await startServer();
  console.log(`🚀 Baymax daemon listening at http://${daemon.config.host}:${daemon.config.port}`);
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
