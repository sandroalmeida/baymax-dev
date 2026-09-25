# M5 Notes

Findings and notes surfaced during Milestone 5 task implementations.

- 2026-09-24 — **[COSMETIC] Explicit server alias lookup**: In `src/supervisor/adapters/homelab.ts`, `HOMELAB_SERVERS` uses lowercase keys (`'llm-server'`, `'tesla-server'`) and normalizes incoming server arguments with `.toLowerCase()`. Surfaced in #M5.1·1.
- 2026-09-24 — **[COSMETIC] Probe latency calculation clamped to positive integer**: `homelabProbe.ts` clamps latency to at least 1ms (`Math.max(1, ...)`) so that sub-millisecond local loopbacks do not produce confusing zero latency readings in telemetry. Surfaced in #M5.1·2.
