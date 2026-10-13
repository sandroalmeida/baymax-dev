# Cosmetic follow-up notes

- 2026-10-10 — Refresh docs/architecture.html and docs/vision.html for runnable Antigravity phases, model discovery, skill alignment and the reply restriction; preserve repository-boundary and badge-state invariants. Source: [Antigravity integration review](../../pr-writeups/integrate-antigravity-cli-harness-pr-writeup.html).
- 2026-10-13 · [ADJACENT] **Live defect (low severity):** an OpenCode or home-lab reply that begins with a slash and a word (`/tmp is fine`) is rewritten into a skill-tool instruction before it is sent (`openCodePrompt` and `OpenCodeAdapter.buildArgs`, `src/supervisor/adapters/opencode.ts` lines 22 and 73); skip the rewrite when `resumeSessionId` is set. See [ADHOC·11 Findings](../task-correct-resumed-message-explanation.html).
