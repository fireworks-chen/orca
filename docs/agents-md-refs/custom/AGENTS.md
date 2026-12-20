# Fork & Custom Development Rules (`fireworks-chen/orca`)

This repository is a personal fork of `stablyai/orca` that stays regularly synced with upstream. Every AI agent (Builder, QA, Reviewer) working in this repo MUST follow these rules on top of the root `AGENTS.md`.

## 1. Branch & PR Discipline (Hard Rules)

- **Protected branches**: NEVER commit, merge, or push directly to `main` or `custom/main`.
  - `main` mirrors `upstream/main` only.
  - `custom/main` is the stable fork trunk updated **only via GitHub Pull Request**.
- **Feature isolation**: Always create a dedicated branch (`feat/<topic>`, `fix/<topic>`, `chore/<topic>`) — preferably in an isolated Git Worktree — branched from `custom/main`.
- **Checkpoints**: Commit small `wip: <milestone>` checkpoints during implementation so any bad turn can be reverted immediately with `git reset --hard HEAD`.
- **No bypassing gates**: Never pass `--no-verify` or push directly to `upstream` (`upstream` push URL is locked to `no_push`).

## 2. Low-Conflict Fork Architecture

To keep upstream syncs painless:

1. **Prefer externalized modules & sidecars**: Put new capabilities (such as native window capture / WebRTC streaming services) in dedicated directories (`extensions/`, `docs/agents-md-refs/custom/`, `src/main/custom/`, `src/renderer/src/custom/`, `mobile/src/custom/`, `native/custom-*`).
2. **Minimal upstream hooks**: When wiring into upstream files, add only the smallest possible import and registration hook. Never refactor unrelated upstream code.
3. **Avoid churn files**: Do not bulk-edit upstream locale catalogs, ratchet baseline files, or unrelated workflows unless strictly required.

## 3. Four-Stage AI Engineering Pipeline

Every non-trivial change follows **Builder -> Real-Device QA -> Local Heterogeneous Review -> PR + CodeRabbit**:

### Stage 1: Builder AI (Implement + Fast Pre-check)

- Work in a dedicated `feat/*` branch or Worktree.
- Run targeted checks (`oxlint`, `oxfmt`, incremental typecheck) so the build launches cleanly before handing off to QA.

### Stage 2: QA AI (Mandatory Real-Device / Real-Runtime Verification)

- **Mock-only unit tests are NOT sufficient for user-facing or runtime features.** Prove the change against the real runtime/device:
  - **Web / Electron UI**: `Playwright` (CDP against real renderer / hidden background app with `ORCA_BACKGROUND_LAUNCH=1`).
  - **Windows native windows / games / desktop apps**: `Orca Computer Use (cua-driver)` (accessibility tree, real clicks/typing, screenshots/recording) + `PyWinAuto` for repeatable regressions.
  - **Mobile (iOS / Android)**: `Maestro` YAML E2E + `ADB` on real device or emulator.
  - **Pure logic / CLI / codecs**: `Vitest` calling real code with minimal mocks.
- **Structured Handoff on Failure**: If QA fails, hand back to Builder AI with:
  1. Exact reproduction steps
  2. Screenshot / recording / trace path
  3. Full stderr / console / crash log excerpt
  4. Expected vs actual behavior

### Stage 3: Local Reviewer AI (Static Scan + Heterogeneous Model Review)

- Ensure all changes are committed (or pass `--uncommitted` during iteration), then run:
  ```powershell
  node docs/agents-md-refs/custom/scripts/local-review.mjs --base custom/main
  ```
- This runs:
  1. **Fork Scope Audit**: lists every touched upstream file vs isolated custom file using NUL-delimited Git diff output.
  2. **Deterministic Static Scan**: runs `semgrep` (when installed) over changed files.
  3. **Heterogeneous AI Review**: runs local `codex review --base custom/main` (using the local Codex subscription) with independent context. Fails if `codex` is unavailable unless `--skip-codex` is explicitly passed.
- **Severity Gate**: Classify findings into `P0` (blocker: bug, crash, security, data loss, unnecessary upstream intrusion), `P1` (should fix), `P2` (nice to have). **PR creation requires `P0 = 0` and all actionable `P1` issues resolved.**

### Stage 4: Pull Request + CodeRabbit Second Review + Protected Merge

- Push the feature branch to `origin` and open a PR targeting `custom/main`:
  ```powershell
  git push -u origin HEAD
  gh pr create --base custom/main --fill
  ```
- Wait for `.github/workflows/custom-pr-gate.yml` (Fork Scope Audit + custom checks) and **CodeRabbit** secondary review.
- If CI or CodeRabbit raises valid issues, fix them on the same branch and push; the human owner performs the final **Squash & Merge** on GitHub.

### Bot Group Handoff Convention (`/pr-evidence/<branch-slug>/`)

- When running the pipeline via an Orca Bot Group (`Dev-Bot`, `QA-Bot`, `Reviewer-Bot`), store handoff packets and real-device evidence under `pr-evidence/<branch-slug>/` (gitignored):
  - `DEV_HANDOFF.md` (`Dev-Bot` -> `QA-Bot`)
  - `QA_REPORT.md` + `evidence/` (`QA-Bot` -> `Reviewer-Bot` or bounce to `Dev-Bot`)
  - `REVIEW_REPORT.md` (`Reviewer-Bot` -> PR or bounce to `Dev-Bot`)
- Bot `SOUL.md` templates and handoff schemas live in `docs/agents-md-refs/custom/bots/`.
- Only plain-text mentions outside quotes and code trigger group handoffs. Dev increments `Round` once per bounce. At `Round >= 3`, escalate to the owner without mentioning another bot.
- QA and Reviewer must verify that the handoff and QA report describe the same branch, full commit SHA and round. A stale PASS requires fresh QA before review or publication.

## 4. Upstream Sync Workflow (PR-Only & Ancestry-Preserving)

Because `custom/main` is protected (PR-only), sync upstream via a merge branch descended from `custom/main` so ancestry is preserved and the sync goes through the same PR gate:

```powershell
git fetch upstream main
git checkout main
git merge --ff-only upstream/main

git checkout -b sync/upstream-YYYYMMDD custom/main
git merge upstream/main
# Resolve any conflicts (rerere is enabled), verify locally, then open a PR to custom/main:
git push -u origin sync/upstream-YYYYMMDD
gh pr create --base custom/main --title "chore(sync): merge upstream/main (YYYY-MM-DD)" --body "Periodic upstream sync."
```

> Note: For periodic upstream sync PRs, merge with a standard **Merge commit** (or allow merge commits for sync PRs) if you want Git to retain exact `upstream/main` merge ancestry; use **Squash & Merge** for all feature PRs.
