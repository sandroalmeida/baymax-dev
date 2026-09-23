# M1 Notes

Findings and notes surfaced during Milestone 1 task implementations.

- 2026-09-22 — **[ADJACENT] tsconfig.json**: Removed `"rootDir": "./src"` from `tsconfig.json` so test files under `test/` compile without `TS6059` ("File is not under 'rootDir'") errors during CI and local typechecking. Fixed inline during M1.0·3.
- 2026-09-22 — **[ADJACENT] Blocking fs calls in findExecutable**: Uses synchronous `fs.accessSync` / `fs.statSync` in `findExecutable` (`src/supervisor/detector.ts`) to check PATH directories. In the low-concurrency daemon context this is benign, but can be migrated to async `fs.promises` if probing becomes frequent or runs across slow network mounts.
