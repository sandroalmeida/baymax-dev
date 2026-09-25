# M4 Notes

Findings and notes surfaced during Milestone 4 task implementations.

- 2026-09-24 — **[COSMETIC] HaltModal backdrop click listener**: `HaltModal.tsx` attaches fallback outside-bounding-rect click listener alongside native `closedby="any"` light dismiss; idempotent state setter makes it benign. Surfaced in #M4.3·4.
- 2026-09-24 — **[COSMETIC] TaskIframeViewer height expansion persistence**: Component `isExpanded` state resets upon tab unmounting; future settings or localStorage persistence can remember user preference. Surfaced in #M4.4·1.
- 2026-09-24 — **[COSMETIC] ReviewHistoryDrawer comment thread expand state**: Individual inline comment expansion toggles are maintained in local component state (`ReviewHistoryDrawer.tsx`); closing and reopening the drawer collapses all comments by default. Surfaced in #M4.4·2.
