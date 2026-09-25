# M5 Notes

Findings and notes surfaced during Milestone 5 task implementations.

- 2026-09-24 — **[COSMETIC] Explicit server alias lookup**: In `src/supervisor/adapters/homelab.ts`, `HOMELAB_SERVERS` uses lowercase keys (`'llm-server'`, `'tesla-server'`) and normalizes incoming server arguments with `.toLowerCase()`. Surfaced in #M5.1·1.
