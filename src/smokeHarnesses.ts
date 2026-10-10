import path from 'node:path';
import {
  SmokeRefusedError,
  daemonDbPath,
  runHarnessSmoke,
  storedPhaseSkills,
  writeMatrix,
} from './supervisor/smoke.js';

// Opt-in live check of the installed harness CLIs; see docs/harness-compatibility.html.
try {
  // BAYMAX_SMOKE_PROBE_MODEL_<HARNESS> picks the slash probe's model when a CLI's default fails.
  const probeModels = Object.fromEntries(
    ['claude', 'codex', 'opencode', 'agy'].flatMap((harness) => {
      const model = process.env[`BAYMAX_SMOKE_PROBE_MODEL_${harness.toUpperCase()}`];
      return model ? [[harness, model]] : [];
    }),
  );
  const matrix = await runHarnessSmoke({
    log: (line) => console.log(line),
    probeModels,
    // The installed phase skills are compared with what the daemon stores, when it stores any.
    skills: storedPhaseSkills(daemonDbPath()),
  });
  const written = await writeMatrix(matrix, path.resolve('docs'));
  console.log(`Wrote ${written.join(' and ')}`);
} catch (error) {
  console.error(error instanceof SmokeRefusedError ? error.message : error);
  process.exitCode = error instanceof SmokeRefusedError ? 2 : 1;
}
