# M5 Notes

Findings and notes surfaced during Milestone 5 task implementations.

- 2026-09-24 — **[COSMETIC] Explicit server alias lookup**: In `src/supervisor/adapters/homelab.ts`, `HOMELAB_SERVERS` uses lowercase keys (`'llm-server'`, `'tesla-server'`) and normalizes incoming server arguments with `.toLowerCase()`. Surfaced in #M5.1·1.
- 2026-09-24 — **[COSMETIC] Probe latency calculation clamped to positive integer**: `homelabProbe.ts` clamps latency to at least 1ms (`Math.max(1, ...)`) so that sub-millisecond local loopbacks do not produce confusing zero latency readings in telemetry. Surfaced in #M5.1·2.
- 2026-09-24 — **[COSMETIC] React SSR string template formatting**: In `ui/src/components/HarnessRegistryView.tsx`, interpolated text nodes inside badge elements were formatted using single template literals (e.g. `{`${server.latencyMs} ms`}`) to ensure consistent server-side rendering without intermediate HTML comment nodes. Surfaced in #M5.1·3.
- 2026-09-24 — **[COSMETIC] Rate card case-insensitive query fallback**: In `src/db/rateCards.ts`, `getRateCard` performs an exact query followed by a `LOWER(model) = LOWER(?)` fallback, preventing model naming discrepancies from failing price lookups during ledger execution. Surfaced in #M5.2·1.

