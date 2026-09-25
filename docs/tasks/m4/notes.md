# M4 Notes

Findings and notes surfaced during Milestone 4 task implementations.

- 2026-09-24 — **[COSMETIC] HaltModal backdrop click listener**: `HaltModal.tsx` attaches fallback outside-bounding-rect click listener alongside native `closedby="any"` light dismiss; idempotent state setter makes it benign. Surfaced in #M4.3·4.
