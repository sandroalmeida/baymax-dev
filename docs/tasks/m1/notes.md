# M1 Notes

Findings and notes surfaced during Milestone 1 task implementations.

- 2026-09-22 — **[ADJACENT] tsconfig.json**: Removed `"rootDir": "./src"` from `tsconfig.json` so test files under `test/` compile without `TS6059` ("File is not under 'rootDir'") errors during CI and local typechecking. Fixed inline during M1.0·3.
