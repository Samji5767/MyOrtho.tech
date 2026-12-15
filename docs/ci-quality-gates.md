# CI quality & dependency gates

Tracker #6 (target 2026-12-31). Workflow: `.github/workflows/ci.yml`.
Dependency updates: `.github/dependabot.yml`.

## What CI runs

On every push to `main`, every pull request targeting `main`, weekly
(Mondays 05:17 UTC, so new CVEs in unchanged code surface), and on manual
dispatch:

| Check (exact job name) | Covers |
|---|---|
| `Frontend (Next.js)` | `npm ci`, ESLint (`next lint`), `tsc --noEmit` typecheck, Vitest unit tests, production `next build` |
| `Backend (NestJS)` | `npm ci`, `tsc --noEmit` typecheck (src + test + specs), production `nest build`, Jest unit tests, Jest e2e (mock-based suites; see gaps) |
| `AI Engine (FastAPI)` | pip install, `pip check`, `compileall` syntax check, pytest |
| `Dependency audit (frontend)` | `npm audit` on the committed lockfile; **high+ in production deps blocks**; full incl.-dev report is non-blocking |
| `Dependency audit (backend)` | Same, for `backend/package-lock.json` |
| `Dependency audit (ai-engine)` | `pip-audit -r requirements.txt` (resolves the unpinned requirements the way the Docker build does) |
| `Compose build` | `docker compose build` for the full stack, after the three app jobs pass |

CI Node is 22, matching `node:22-alpine` in the frontend/backend
Dockerfiles. Actions are pinned to full commit SHAs; the workflow token is
read-only (`permissions: contents: read`); superseded runs on a ref are
cancelled (except the weekly scheduled run); every job has a timeout.
There are deliberately **no `paths:` filters** — required checks must
report on every PR, or they either block merges forever or silently stop
gating.

## Repo-admin steps required to enforce this (cannot be done from code)

Branch protection and Dependabot toggles are repository settings; a
repo admin must do the following once, after this branch is merged and CI
has run at least once (check names only become selectable after they have
reported):

1. **Settings → Branches → Add branch protection rule** (or a ruleset)
   for `main`:
   - Require a pull request before merging (≥1 approval recommended).
   - **Require status checks to pass before merging**, and select all
     seven checks from the table above, by their exact names.
   - "Require branches to be up to date before merging" is recommended
     for a PHI platform, at the cost of more CI re-runs; enable it unless
     merge volume makes it painful.
   - Consider "Do not allow bypassing the above settings" so admins are
     gated too.
2. **Settings → Code security and analysis**:
   - Enable **Dependabot alerts** and **Dependabot security updates**.
   - Enable **Dependabot version updates** (activates
     `.github/dependabot.yml`).
   - Enable **secret scanning** and **push protection** (recommended;
     the repo handles PHI-adjacent config and API keys).
3. Confirm the weekly scheduled run is not disabled (Actions tab →
   CI workflow; scheduled workflows are auto-disabled on forks and after
   long inactivity on some plans).

Until step 1 is done, CI is advisory only: a red run does not stop a
merge. That is the single most important follow-up to this change.

## Dependency-audit policy

- **Blocking:** high/critical vulnerabilities in production dependencies
  (`npm audit --omit=dev --audit-level=high`; `pip-audit` on
  `ai-engine/requirements.txt`). This implements SECURITY.md's "CI
  dependency scanning enabled; no known-critical CVEs shipped", with
  high as the floor.
- **Non-blocking but visible:** the full `npm audit` report including dev
  dependencies and lower severities runs first in each audit job.
- **When the gate goes red:** update the dependency (Dependabot PRs are
  the normal path). Do not lower `--audit-level` or add
  `continue-on-error` to make it pass. If a fix genuinely does not exist
  yet, document a time-boxed exception in the PR that introduces it
  (advisory ID, why it is not exploitable here, expiry date / tracking
  issue); for pip-audit that is `--ignore-vuln <ID>` with a comment.
- Dependabot PRs must pass the same required checks as human PRs. Do not
  enable auto-merge for them without a separate decision.

## Known gaps / follow-ups (not silently assumed away)

1. **Backend has no ESLint** config, dependency, or `lint` script, so
   there is no backend lint gate (the old `make lint` ran a backend build
   with `|| true`, i.e. nothing; it now runs frontend lint + both
   typechecks). Adding ESLint to the backend will likely surface existing
   violations and should be its own change.
2. **Backend full-app e2e smoke suite self-skips** without
   `DATABASE_URL` (`backend/test/smoke.e2e-spec.ts`); the health and
   auth-me e2e suites are mock-based and do run. Wiring a Postgres
   service container + migrations + seed so the smoke suite actually
   executes is a follow-up.
3. **ai-engine Python version mismatch:** CI tests 3.11, but
   `ai-engine/Dockerfile` ships `python:3.10-slim`, which is end-of-life
   (Oct 2026). Bump the Dockerfile to 3.11+ (and re-validate the
   torch/MONAI stack) rather than downgrading CI.
4. **Python requirements are unpinned** (`>=`, no lockfile), so installs
   and pip-audit resolve "latest compatible" each run — reproducible
   builds are not guaranteed. Pin/lock them (e.g. `pip-compile` or uv),
   after which the audit step should switch to `pip-audit --no-deps`.
5. **Not gated:** `tgn-service/` and `meshsegnet-service/` (legacy pinned
   Python stacks — auditing/updating them needs a modernisation decision,
   not automated PR noise) and `export/` (snapshot copy, not a shipped
   service). The Compose build does build the meshsegnet image.
6. **No coverage gate.** Frontend (`test:coverage`) and backend
   (`test:cov`) coverage scripts exist but coverage thresholds are not
   enforced; set a floor once current coverage is measured in CI.
7. **Frontend `next lint`** is deprecated in Next.js 15+; when Next is
   upgraded, migrate to the ESLint CLI in the same change or lint will
   silently disappear.

## Running the same checks locally

```sh
cd frontend && npm ci && npm run lint && npm run typecheck && npm test && npm run build
cd backend  && npm ci && npm run typecheck && npm run build && npm test && npm run test:e2e
cd ai-engine && pip install -r requirements.txt -r requirements-dev.txt \
  && python -m compileall src && pytest
# Dependency audits (no install needed for npm):
cd frontend && npm audit --package-lock-only --omit=dev --audit-level=high
cd backend  && npm audit --package-lock-only --omit=dev --audit-level=high
cd ai-engine && pip install pip-audit==2.9.0 && pip-audit -r requirements.txt
```
