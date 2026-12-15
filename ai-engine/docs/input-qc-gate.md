# Segmentation input-QC gate

Licence-clean original MyOrtho.tech engineering (`src/input_qc.py`,
pure NumPy, no new dependencies). Production segmentation stays MANUAL
until licensing and clinical validation are complete; this gate sits
ahead of whichever licensed model is chosen.

## Why

A 2026-12-15 research evaluation ran in ~42 s/scan on CPU but quality
collapsed (OA 0.325 vs checkpoint-reported 0.9613) because the input
mesh was out of distribution: non-manifold re-export, 7.1% isolated
vertices, simplification 28,958 vs 16,000 target faces, 24.4% valid
unwrapped pixels, ~88% background prediction. Never let a malformed or
mis-oriented scan reach the model silently.

## Stages

1. **Intake** (`intake_qc`): jaw declared, vertex/face bounds, finite
   coordinates, face indices, isolated-vertex share, largest component
   / component count, manifold edges, Euler characteristic, degenerate
   and duplicate faces, winding consistency, arch scale (mm),
   orientation (z extent smallest — flagged, never guessed).
2. **Preprocessing** (`preprocessing_qc`): simplification achieved vs
   target ratio, unwrapped-input coverage floor, vertex-order
   preservation. Unsupplied inputs are reported `skipped`, never
   silently passed.
3. **Output sanity** (`output_qc`): background-share band, tooth-count
   plausibility, FDI validity per jaw (upper 11–18/21–28, lower
   31–38/41–48), duplicate identities (when instances supplied),
   per-tooth fragmentation, relative tooth size.

`full_qc` merges stages. `QcReport.route` is `manual` if any hard check
fails, with named reasons; metrics are recorded per case for
observability / manufacturing traceability (`report.to_dict()`).

## Router integration

`SEGMENTATION_INPUT_QC` env var in `src/routing.py`:

- `warn` (default): intake failures are logged and attached to result
  warnings; output-sanity failures also set `requires_manual_review`.
  Nothing is blocked — safe to enable before calibration on real scans.
- `enforce`: intake failure routes directly to MANUAL with reasons;
  AI output failing sanity checks is discarded for MANUAL.
- `off`: skip QC.

MANUAL routing is never gated. QC load/parse errors never crash routing.

## Calibration

Thresholds (`QcThresholds`) are starting points calibrated on:

- the 48 synthetic Own Dataset v0 arches — all pass intake + output
  (largest-component threshold widened for per-tooth synthetic
  components: largest 11.7–13.1%, 13–17 components);
- deliberately corrupted fixtures in `tests/test_input_qc.py`
  (23 tests: isolated vertices, flipped winding, non-manifold, wrong
  scale, sideways orientation, simplification miss 28,958/16,000,
  coverage 24.4%, ~88% background, invalid FDI, fragmented tooth,
  duplicate identity, …);
- the challenge sample scan `0EJBIPTC_lower.obj` fails intake on
  `isolated_vertices` (7.09%) and `euler_characteristic` (−4913),
  reproducing the original failure as a named MANUAL route.

Re-calibrate on the first consented real scans before switching the
router to `enforce` in production.
