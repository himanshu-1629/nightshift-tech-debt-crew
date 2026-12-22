# Tech Debt Night Crew

An autonomous, crash-safe multi-stage agent pipeline that pulls real open issues from **SonarQube Cloud**, blocks security/auth/config edits with a **Risk Gatekeeper**, applies minimal targeted fixes via the **Tirion CLI**, verifies builds and linting per workspace, and pushes isolated `nightshift/fix-*` branches for human review.

## Live Run Results — `himanshu-1629/ALIGNX` (Dec 22, 2026)

- **Log Window:** `2026-12-22T09:20:09.857Z` -> `2026-12-22T15:37:25.423Z` (**6h 17m**)
- **SonarQube Project Key:** `himanshu-1629_ALIGNX` (`statuses=OPEN`)

| Metric | Count | Notes |
| :--- | :---: | :--- |
| Open issues fetched | **91** | Live SonarQube Cloud REST API scan |
| Fixed & pushed | **39** | Isolated `nightshift/fix-*` branches on `origin` |
| Crash-recovered & pushed | **2** | Verified pull-the-plug (`Ctrl+C`) + live recovery |
| **Total resolved & pushed** | **41** | `41` pushed, `0` unpushed |
| Skipped by Risk Gatekeeper | **25** | Vulnerabilities, security-impact smells, auth & config files |
| Failed / safely reverted | **12** | Includes 2 caught by scoped `oxlint` + quota stop |
| Untouched remaining | **13** | Ready to resume after daily API quota resets |

> **Why the run stopped at issue #78 of 91:** Google AI Studio's free-tier daily cap (`500` requests/day on `gemini-3.5-flash-lite`) returned `RESOURCE_EXHAUSTED` on `AaKcy90RXg_YN7gobX1W` (`OnboardingModule.tsx:200`). The pipeline preserved its checkpoint cleanly (`inProgress: null`).

### Sample Verified Branches on GitHub
- `nightshift/fix-aakcy9yexg_yn7gobx0z` — `backend/src/controllers/marketController.ts:521` (`parseInt` -> `Number.parseInt`, fixed)
- `nightshift/fix-aakcy9yexg_yn7gobx0y` — `backend/src/controllers/marketController.ts:520` (`parseInt` -> `Number.parseInt`, crash-recovered)
- `nightshift/fix-aakcy9zjxg_yn7gobx1j` — `frontend/src/components/modules/TalentAtlasModule.tsx:928` (keyboard/ARIA accessibility, fixed)

## Four-Stage Architecture

1. **Scanner Agent (`scanner.scan_sonar_issues`)** — Queries SonarQube Cloud's `/api/issues/search` API (`statuses=OPEN&ps=100`). Fails loudly instead of falling back to mock issues.
2. **Risk Gatekeeper Agent (`gatekeeper.evaluate_issue`)** — Hard-blocks `VULNERABILITY`, `SECURITY_HOTSPOT`, `SECURITY`-impact code smells, sensitive keywords, and protected paths (`.env*`, `auth`, `security`, `config`, `package*.json`, `tsconfig*.json`, `Dockerfile`).
3. **Tirion Worker Agent (`worker.process_issue`)** — Creates/resumes an isolated branch (`nightshift/fix-<issueKey>`), writes an atomic `inProgress` checkpoint before invoking `tirion --prompt ... --format result-json` via `execFileSync` (no shell string interpolation), and skips empty diffs.
4. **Verifier & Reporter Agent (`verifier.validate_changes`, `reporter.generate_morning_report`)** — Routes checks to the touched workspace:
   - `frontend/`: `npm run build` (`tsc -b && vite build`) + **scoped `oxlint`** on modified files only
   - `backend/`: `npm run typecheck` (`tsc --noEmit`) + `npm run build` (`tsc`)
   - Python (`.py`): `python3 -B` AST syntax verification (no `__pycache__`)
   - Rejects commits if any sensitive/config file was modified, commits and pushes on pass, reverts cleanly on fail, and updates `runs/morning-report.md`.

### Orchestration & Telemetry
All five stage functions are wrapped with `traced(fn, { name, kind })` from `@future-agi/omega-sdk` (with `@future-agi/omega-core` and `@future-agi/omega-memory` installed). Durable state, crash checkpoints, and audit logs are currently persisted locally under `runs/` (`state.json`, `night-shift.log`, `morning-report.md`).

## Reliability Safeguards

- **Atomic Checkpointing:** Writes to `runs/state.json.tmp` and swaps via `fs.renameSync` so abrupt termination never corrupts state.
- **Crash Recovery:** Preserves `inProgress` on `SIGINT` / exit code `130` and resumes that exact branch on restart without re-running completed fixes.
- **Timeout Isolation:** 6-minute per-issue timeout (`TIRION_TIMEOUT_MS = 360000`); `ETIMEDOUT` / `SIGTERM` / exit code `143` reverts that single issue and continues the run.
- **Network Pause & Sync:** Polls SonarQube Cloud every 30s when offline, pauses without exhausting the queue, retries interrupted issues up to 3x, and pushes delayed local branches when back online.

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
- **Pre-existing lint error:** `RecommendationsModule.tsx` has a pre-existing `rules-of-hooks` error caught by scoped `oxlint`, safely blocking auto-commits on that file until fixed manually.
- **Remote trace export:** Wire a `TraceSink` implementation via `setTraceSink()` to export `traced()` spans alongside local `runs/` artifacts.
