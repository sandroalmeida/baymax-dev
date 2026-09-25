import { startServer } from './server/index.js';

try {
  const daemon = await startServer();
  console.log(`🚀 Baymax daemon listening at http://${daemon.config.host}:${daemon.config.port}`);
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
