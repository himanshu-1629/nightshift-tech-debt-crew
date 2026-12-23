# Tech Debt Night Crew

An autonomous, crash-safe multi-stage agent pipeline that pulls real open issues from **SonarQube Cloud**, blocks security/auth/config edits with a **Risk Gatekeeper**, applies minimal targeted fixes via the **Tirion CLI**, verifies builds and linting per workspace, and pushes isolated `nightshift/fix-*` branches for human review.

## Live Run Results — `himanshu-1629/ALIGNX` (Dec 22–23, 2026)

- **Day 1 Window:** `2026-12-22T09:20:09.857Z` -> `2026-12-22T15:37:25.423Z` (**6h 17m**)
- **Day 2 Window:** `2026-12-23T09:04:51.033Z` -> `2026-12-23T14:38:09.719Z` (**1h 26m** active / **5h 33m** wall-clock, incl. **4h 07m** offline pause)
- **SonarQube Project Key:** `himanshu-1629_ALIGNX` (`statuses=OPEN`)

| Metric | Count | Notes |
| :--- | :---: | :--- |
| Open issues fetched | **91** | Live SonarQube Cloud REST API scan |
| Fixed & pushed | **52** | Isolated `nightshift/fix-*` branches on `origin` (`39` Day 1 + `13` Day 2) |
| Crash-recovered & pushed | **3** | Verified `Ctrl+C` (`SIGINT`) + quota-reset resumption (`x0y`, `x1q`, `x1W`) |
| **Total resolved & pushed** | **55** | `55` pushed, `0` unpushed (**83.3%** of 66 safe, non-skipped issues) |
| Skipped by Risk Gatekeeper | **25** | `18` vulnerabilities, `2` security code smells, `5` auth/config files |
| Failed / safely reverted | **11** | Includes 2 blocked by scoped `oxlint` (`RecommendationsModule.tsx`) |
| Untouched remaining | **0** | Full queue completed (`inProgress: None`) |

> **Real-world resilience proven live:** Day 1 stopped cleanly after Google AI Studio's free-tier daily cap (`500` requests/day on `gemini-3.5-flash-lite`) returned `RESOURCE_EXHAUSTED` on `AaKcy90RXg_YN7gobX1W` (`OnboardingModule.tsx:200`), preserving the checkpoint (`inProgress: null`). After the daily reset on Dec 23, the pipeline resumed **14 / 14** remaining issues across TypeScript, React TSX, and Python, survived HTTP `503` retries, and **paused automatically during a 4h 07m offline drop** (`10:05:22Z` -> `14:12:56Z`) before finishing cleanly with zero lost state.

### Sample Verified Branches on GitHub
- `nightshift/fix-aakcy9yexg_yn7gobx0z` — `backend/src/controllers/marketController.ts:521` (`parseInt` -> `Number.parseInt`, fixed)
- `nightshift/fix-aakcy9yexg_yn7gobx0y` — `backend/src/controllers/marketController.ts:520` (`parseInt` -> `Number.parseInt`, crash-recovered)
- `nightshift/fix-aakcy9zjxg_yn7gobx1j` — `frontend/src/components/modules/TalentAtlasModule.tsx:928` (keyboard/ARIA accessibility, fixed)
- `nightshift/fix-aakcy90rxg_yn7gobx1w` — `frontend/src/components/modules/OnboardingModule.tsx:200` (form label association, crash-recovered after Day 1 quota reset)
- `nightshift/fix-aakcy9x-xg_yn7gobx0r` — `backend/engine/dna_generator.py:30` (Python engine fix, verified via `python3 -B` AST check)

## Four-Stage Architecture

1. **Scanner Agent (`scanner.scan_sonar_issues`)** — Queries SonarQube Cloud's `/api/issues/search` API (`statuses=OPEN&ps=100`). Fails loudly instead of falling back to mock issues.
2. **Risk Gatekeeper Agent (`gatekeeper.evaluate_issue`)** — Hard-blocks `VULNERABILITY`, `SECURITY_HOTSPOT`, `SECURITY`-impact code smells, sensitive keywords, and protected paths (`.env*`, `auth`, `security`, `config`, `package*.json`, `tsconfig*.json`, `Dockerfile`).
3. **Tirion Worker Agent (`worker.process_issue`)** — Creates/resumes an isolated branch (`nightshift/fix-<issueKey>`), writes an atomic `inProgress` checkpoint before invoking `tirion --prompt ... --format result-json` via `execFileSync` (with fixed-directory binary resolution via `resolveBin()` and no shell string interpolation), and skips empty diffs.
4. **Verifier & Reporter Agent (`verifier.validate_changes`, `reporter.generate_morning_report`)** — Routes checks to the touched workspace:
   - `frontend/`: `npm run build` (`tsc -b && vite build`) + **scoped `oxlint`** on modified files only
   - `backend/`: `npm run typecheck` (`tsc --noEmit`) + `npm run build` (`tsc`)
   - Python (`.py`): `python3 -B` AST syntax verification (no `__pycache__`)
   - Rejects commits if any sensitive/config file was modified, commits and pushes on pass, reverts cleanly on fail, and updates `runs/morning-report.md`.

### Orchestration & Telemetry
All five stage functions are wrapped with `traced(fn, { name, kind })` from `@future-agi/omega-sdk` (with `@future-agi/omega-core` and `@future-agi/omega-memory` installed). Durable state, crash checkpoints, and audit logs are currently persisted locally under `runs/` (`state.json`, `night-shift.log`, `morning-report.md`).

## Reliability & Security Safeguards

- **Atomic Checkpointing:** Writes to `runs/state.json.tmp` and swaps via `fs.renameSync` so abrupt termination never corrupts state.
- **Crash Recovery:** Preserves `inProgress` on `SIGINT` / exit code `130` and resumes that exact branch on restart without re-running completed fixes.
- **Timeout Isolation:** 6-minute per-issue timeout (`TIRION_TIMEOUT_MS = 360000`); `ETIMEDOUT` / `SIGTERM` / exit code `143` reverts that single issue and continues the run.
- **Network Pause & Sync:** Polls SonarQube Cloud every 30s when offline, pauses without exhausting the queue, retries interrupted issues up to 3x, and pushes delayed local branches when back online.
- **Self-Verified Security (`S4036`):** Resolves `git`, `npm`, `npx`, `python3`, and `tirion` from fixed directories via `resolveBin()` (`fcc1c0c`), clearing SonarQube Cloud's `javascript:S4036` check on this repo (`✓ 1 / 1`).

## Quickstart

```bash
npm install
cp .env.example .env   # add SONAR_TOKEN, SONAR_PROJECT_KEY, TARGET_REPO_PATH
node --check src/index.js
caffeinate -i npm start
```

See `runs/morning-report.md` for the full itemized report and `runs/night-shift.log` for timestamped logs.

## Known Trade-offs & Next Steps

- **Branch isolation vs. merge conflicts:** Each fix branches off `main` independently, so files with multiple issues (e.g., `OnboardingModule.tsx`, `ParentModule.tsx`) will likely need conflict resolution when merging multiple PRs.
- **Semantic review still matters:** Static builds and typechecks catch syntax/type regressions, not every subtle behavior change (e.g., regex simplification in `llmService.ts` or label targets in `OnboardingModule.tsx`). Keeping fixes on isolated draft PRs keeps a human in the loop before merging.
- **Pre-existing lint error:** `RecommendationsModule.tsx` has a pre-existing `rules-of-hooks` error caught by scoped `oxlint`, safely blocking auto-commits on that file until fixed manually.
- **Remote trace export:** Wire a `TraceSink` implementation via `setTraceSink()` to export `traced()` spans alongside local `runs/` artifacts.

## AI Tools Used

Built with Tirion; Gemini was also used for planning, debugging assistance, documentation, and submission copy.
