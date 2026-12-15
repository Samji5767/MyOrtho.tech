"""
Segmentation input-QC gate — licence-clean original MyOrtho.tech engineering.

Why this exists
---------------
A research evaluation on 2026-12-15 showed CPU inference was fast enough
(~42 s/scan) but quality collapsed because the input mesh was out of
distribution for the pipeline: a non-manifold re-export with 7,867 isolated
vertices, mesh simplification missing its face-count target
(28,958 vs 16,000), only 24.4% valid unwrapped pixels, and a prediction
that was ~88% background. Compute was not the blocker; input quality was.

Lesson, whichever licensed model is eventually chosen: never let a
malformed or mis-oriented scan reach the model silently. Check first,
and route failures to MANUAL review with the failed check named — never
silently into treatment planning or manufacturing.

Design
------
Three stages, pure functions over numpy arrays (no trimesh/torch import,
so the gate is testable without the heavy ML stack):

  1. Intake        — before any model runs: parse/bounds/finite coords,
                     isolated-vertex share, largest-component share,
                     manifold/Euler, degenerate/duplicate faces, winding
                     consistency, declared jaw, arch scale plausibility,
                     orientation flagging (flag, do not guess).
  2. Preprocessing — after normalisation: simplification target vs
                     achieved, unwrapped-input coverage floor,
                     vertex-order preservation.
  3. Output sanity — before a clinician sees a proposal: background
                     share band, tooth-count plausibility, FDI validity
                     per jaw, duplicate identities, per-tooth
                     fragmentation, relative tooth size.

Every check returns a named result; the report carries an overall route
decision ("proceed" or "manual") with reasons, plus metrics recorded per
case for observability / manufacturing traceability.

Thresholds live in QcThresholds with calibration notes. They are
starting points, calibrated against the synthetic Own Dataset v0 arches
and deliberately corrupted fixtures (see tests/test_input_qc.py), and
must be re-calibrated on the first consented real scans before any
enforcement in production. Production segmentation stays MANUAL until
licensing and clinical validation are complete.
"""
from __future__ import annotations

import logging
from dataclasses import asdict, dataclass, field
from typing import Dict, List, Optional, Sequence

import numpy as np

logger = logging.getLogger("ai-engine.input_qc")

VALID_FDI = {
    "upper": frozenset(list(range(11, 19)) + list(range(21, 29))),
    "lower": frozenset(list(range(31, 39)) + list(range(41, 49))),
}


@dataclass(frozen=True)
class QcThresholds:
    """Calibration starting points — see module docstring.

    Basis: synthetic Own Dataset v0 arches (2.3k-2.9k vertices, arch
    width ~33 mm, depth ~38-42 mm) and typical intraoral scans
    (50k-300k vertices, arch ~50-70 mm wide). Bounds are deliberately
    wide so legitimate scans pass; the failures they must catch are
    gross (7.1% isolated vertices, 24.4% coverage, 88% background).
    Re-calibrate on consented real scans before enforcing.
    """

    # Intake
    min_vertices: int = 500
    max_vertices: int = 2_000_000
    min_faces: int = 500
    max_faces: int = 4_000_000
    max_isolated_vertex_share: float = 0.01
    # A real intraoral scan is one surface (largest component ~100%);
    # synthetic Own Dataset v0 arches are per-tooth components plus
    # gingiva (largest 11.7-13.1% over 48 arches, 13-17 components).
    # The gate therefore catches shattered meshes, not separated teeth.
    min_largest_component_share: float = 0.05
    max_component_count: int = 32
    max_nonmanifold_edge_share: float = 0.001
    min_euler_characteristic: int = -100
    max_degenerate_face_share: float = 0.001
    max_duplicate_face_share: float = 0.001
    max_winding_conflict_share: float = 0.01
    # Arch scale in millimetres: largest extent of a single-jaw arch.
    min_arch_extent_mm: float = 25.0
    max_arch_extent_mm: float = 120.0
    min_extent_mm: float = 3.0
    # Preprocessing
    simplification_ratio_min: float = 0.80   # achieved / target
    simplification_ratio_max: float = 1.25
    min_coverage_share: float = 0.60        # valid unwrapped pixels
    # Output sanity
    min_background_share: float = 0.05
    max_background_share: float = 0.70
    min_teeth: int = 6
    max_teeth: int = 16
    min_tooth_largest_component_share: float = 0.95
    tooth_size_ratio_min: float = 0.20       # vs median tooth size
    tooth_size_ratio_max: float = 3.0


@dataclass
class QcCheck:
    name: str
    stage: str                       # intake | preprocessing | output
    status: str                      # pass | fail | warn | skipped
    detail: str = ""
    value: Optional[float] = None
    threshold: Optional[str] = None

    @property
    def failed(self) -> bool:
        return self.status == "fail"


@dataclass
class QcReport:
    checks: List[QcCheck] = field(default_factory=list)
    metrics: Dict[str, float] = field(default_factory=dict)

    @property
    def failures(self) -> List[QcCheck]:
        return [c for c in self.checks if c.failed]

    @property
    def warnings(self) -> List[QcCheck]:
        return [c for c in self.checks if c.status == "warn"]

    @property
    def route(self) -> str:
        """'manual' if any hard check failed, else 'proceed'."""
        return "manual" if self.failures else "proceed"

    @property
    def reasons(self) -> List[str]:
        return [f"{c.stage}.{c.name}: {c.detail}" for c in self.failures]

    def merge(self, other: "QcReport") -> "QcReport":
        self.checks.extend(other.checks)
        self.metrics.update(other.metrics)
        return self

    def to_dict(self) -> dict:
        return {
            "route": self.route,
            "reasons": self.reasons,
            "checks": [asdict(c) for c in self.checks],
            "metrics": self.metrics,
        }


# ── helpers ──────────────────────────────────────────────────────────────────

def _components(n_vertices: int, faces: np.ndarray,
                vertex_mask: Optional[np.ndarray] = None) -> np.ndarray:
    """Connected-component id per vertex (union-find over face edges).

    If vertex_mask is given, only masked vertices/edges participate;
    unmasked vertices get component -1.
    """
    parent = np.arange(n_vertices)

    def find(x: int) -> int:
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    if len(faces):
        edges = np.vstack([faces[:, [0, 1]], faces[:, [1, 2]], faces[:, [2, 0]]])
        if vertex_mask is not None:
            keep = vertex_mask[edges[:, 0]] & vertex_mask[edges[:, 1]]
            edges = edges[keep]
        for a, b in edges:
            ra, rb = find(int(a)), find(int(b))
            if ra != rb:
                parent[rb] = ra
    roots = np.array([find(i) for i in range(n_vertices)])
    if vertex_mask is not None:
        roots = np.where(vertex_mask, roots, -1)
    return roots


def _check(report: QcReport, name: str, stage: str, ok: bool, detail: str,
           value: Optional[float] = None, threshold: Optional[str] = None,
           warn_only: bool = False) -> None:
    status = "pass" if ok else ("warn" if warn_only else "fail")
    report.checks.append(QcCheck(name, stage, status, detail, value, threshold))


# ── stage 1: intake ──────────────────────────────────────────────────────────

def intake_qc(vertices, faces, jaw: Optional[str],
              thresholds: QcThresholds = QcThresholds()) -> QcReport:
    """Validate a raw scan mesh before any model runs."""
    t = thresholds
    report = QcReport()
    v = np.asarray(vertices, dtype=float)
    f = np.asarray(faces, dtype=np.int64)
    if v.ndim != 2 or v.shape[1] != 3:
        v = np.empty((0, 3))
    if f.ndim != 2 or f.shape[1] != 3:
        f = np.empty((0, 3), dtype=np.int64)
    n_v, n_f = len(v), len(f)
    report.metrics.update(vertex_count=float(n_v), face_count=float(n_f))

    _check(report, "jaw_declared", "intake", jaw in VALID_FDI,
           f"jaw={jaw!r}", threshold="upper|lower")
    _check(report, "vertex_count", "intake",
           t.min_vertices <= n_v <= t.max_vertices,
           f"{n_v} vertices", float(n_v),
           f"{t.min_vertices}..{t.max_vertices}")
    _check(report, "face_count", "intake",
           t.min_faces <= n_f <= t.max_faces,
           f"{n_f} faces", float(n_f), f"{t.min_faces}..{t.max_faces}")
    if n_v == 0 or n_f == 0:
        return report

    finite = bool(np.isfinite(v).all())
    _check(report, "finite_coordinates", "intake", finite,
           "all coordinates finite" if finite else "NaN/Inf coordinates present")
    in_range = bool(f.min() >= 0 and f.max() < n_v)
    _check(report, "face_indices_in_range", "intake", in_range,
           f"face index range {f.min()}..{f.max()} for {n_v} vertices")
    if not (finite and in_range):
        return report

    referenced = np.zeros(n_v, dtype=bool)
    referenced[np.unique(f)] = True
    isolated_share = 1.0 - referenced.mean()
    report.metrics["isolated_vertex_share"] = float(isolated_share)
    _check(report, "isolated_vertices", "intake",
           isolated_share <= t.max_isolated_vertex_share,
           f"{isolated_share:.2%} isolated vertices",
           float(isolated_share), f"<= {t.max_isolated_vertex_share:.2%}")

    roots = _components(n_v, f)
    _, counts = np.unique(roots[referenced], return_counts=True)
    largest_share = counts.max() / max(referenced.sum(), 1)
    report.metrics["largest_component_share"] = float(largest_share)
    report.metrics["component_count"] = float(len(counts))
    _check(report, "largest_component", "intake",
           largest_share >= t.min_largest_component_share
           and len(counts) <= t.max_component_count,
           f"largest component {largest_share:.2%} of referenced vertices "
           f"({len(counts)} components)",
           float(largest_share),
           f">= {t.min_largest_component_share:.2%} and "
           f"<= {t.max_component_count} components")

    # Edge manifoldness + Euler characteristic
    edges = np.vstack([f[:, [0, 1]], f[:, [1, 2]], f[:, [2, 0]]])
    undirected = np.sort(edges, axis=1)
    uniq_edges, edge_counts = np.unique(undirected, axis=0, return_counts=True)
    nonmanifold_share = float((edge_counts > 2).mean()) if len(edge_counts) else 0.0
    euler = int(referenced.sum() - len(uniq_edges) + n_f)
    report.metrics["nonmanifold_edge_share"] = nonmanifold_share
    report.metrics["euler_characteristic"] = float(euler)
    _check(report, "manifold_edges", "intake",
           nonmanifold_share <= t.max_nonmanifold_edge_share,
           f"{nonmanifold_share:.3%} edges shared by >2 faces",
           nonmanifold_share, f"<= {t.max_nonmanifold_edge_share:.3%}")
    _check(report, "euler_characteristic", "intake",
           euler >= t.min_euler_characteristic,
           f"Euler characteristic {euler}", float(euler),
           f">= {t.min_euler_characteristic}")

    # Degenerate / duplicate faces
    tri = v[f]
    areas2 = np.linalg.norm(
        np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0]), axis=1)
    degenerate_share = float((areas2 <= 1e-12).mean())
    sorted_faces = np.sort(f, axis=1)
    duplicate_share = 1.0 - len(np.unique(sorted_faces, axis=0)) / n_f
    report.metrics["degenerate_face_share"] = degenerate_share
    report.metrics["duplicate_face_share"] = float(duplicate_share)
    _check(report, "degenerate_faces", "intake",
           degenerate_share <= t.max_degenerate_face_share,
           f"{degenerate_share:.3%} degenerate faces",
           degenerate_share, f"<= {t.max_degenerate_face_share:.3%}")
    _check(report, "duplicate_faces", "intake",
           duplicate_share <= t.max_duplicate_face_share,
           f"{duplicate_share:.3%} duplicate faces",
           float(duplicate_share), f"<= {t.max_duplicate_face_share:.3%}")

    # Winding consistency: an undirected edge used twice in the SAME
    # direction indicates flipped faces.
    _, directed_counts = np.unique(edges, axis=0, return_counts=True)
    conflict_share = float((directed_counts > 1).sum() / max(len(uniq_edges), 1))
    report.metrics["winding_conflict_share"] = conflict_share
    _check(report, "winding_consistency", "intake",
           conflict_share <= t.max_winding_conflict_share,
           f"{conflict_share:.2%} edges with same-direction reuse",
           conflict_share, f"<= {t.max_winding_conflict_share:.2%}")

    # Arch scale / units plausibility (millimetres assumed)
    extents = v.max(axis=0) - v.min(axis=0)
    report.metrics.update(
        extent_x_mm=float(extents[0]), extent_y_mm=float(extents[1]),
        extent_z_mm=float(extents[2]))
    _check(report, "arch_scale", "intake",
           t.min_arch_extent_mm <= extents.max() <= t.max_arch_extent_mm
           and extents.min() >= t.min_extent_mm,
           f"extents {extents.round(1).tolist()} mm",
           float(extents.max()),
           f"max extent {t.min_arch_extent_mm}..{t.max_arch_extent_mm} mm")

    # Orientation: for a single-jaw arch in the usual convention the
    # vertical (z) extent is the smallest. Flag — do not guess — when
    # that does not hold, since a mis-oriented scan silently destroys
    # model quality.
    _check(report, "orientation", "intake",
           bool(extents[2] <= extents[0] and extents[2] <= extents[1]),
           f"z extent {extents[2]:.1f} mm vs x {extents[0]:.1f}, "
           f"y {extents[1]:.1f} (z should be smallest)",
           float(extents[2]), "z extent is smallest")
    return report


# ── stage 2: preprocessing ───────────────────────────────────────────────────

def preprocessing_qc(simplification_target_faces: Optional[int] = None,
                     simplification_achieved_faces: Optional[int] = None,
                     coverage_share: Optional[float] = None,
                     vertex_order: Optional[Sequence[int]] = None,
                     original_vertex_count: Optional[int] = None,
                     thresholds: QcThresholds = QcThresholds()) -> QcReport:
    """Validate normalisation outputs. Unsupplied inputs are 'skipped',
    never silently passed."""
    t = thresholds
    report = QcReport()

    if simplification_target_faces and simplification_achieved_faces:
        ratio = simplification_achieved_faces / simplification_target_faces
        report.metrics["simplification_ratio"] = float(ratio)
        _check(report, "simplification_target", "preprocessing",
               t.simplification_ratio_min <= ratio <= t.simplification_ratio_max,
               f"achieved {simplification_achieved_faces} vs target "
               f"{simplification_target_faces} faces (ratio {ratio:.2f})",
               float(ratio),
               f"{t.simplification_ratio_min}..{t.simplification_ratio_max}")
    else:
        report.checks.append(QcCheck(
            "simplification_target", "preprocessing", "skipped",
            "simplification target/achieved not supplied"))

    if coverage_share is not None:
        report.metrics["coverage_share"] = float(coverage_share)
        _check(report, "input_coverage", "preprocessing",
               coverage_share >= t.min_coverage_share,
               f"{coverage_share:.1%} valid unwrapped pixels",
               float(coverage_share), f">= {t.min_coverage_share:.0%}")
    else:
        report.checks.append(QcCheck(
            "input_coverage", "preprocessing", "skipped",
            "coverage share not supplied"))

    if vertex_order is not None and original_vertex_count is not None:
        order = np.asarray(vertex_order)
        preserved = (len(order) == original_vertex_count
                     and len(np.unique(order)) == original_vertex_count
                     and order.min() >= 0
                     and order.max() < original_vertex_count)
        _check(report, "vertex_order_preserved", "preprocessing", bool(preserved),
               f"mapping length {len(order)} vs original "
               f"{original_vertex_count} vertices",
               float(len(order)), "permutation of original vertices")
    else:
        report.checks.append(QcCheck(
            "vertex_order_preserved", "preprocessing", "skipped",
            "vertex-order mapping not supplied"))
    return report


# ── stage 3: output sanity ───────────────────────────────────────────────────

def output_qc(labels, jaw: Optional[str], faces=None, instances=None,
              thresholds: QcThresholds = QcThresholds()) -> QcReport:
    """Validate a per-vertex FDI label proposal before clinician review."""
    t = thresholds
    report = QcReport()
    labels = np.asarray(labels, dtype=np.int64).ravel()
    n = len(labels)
    report.metrics["labelled_vertices"] = float(n)
    _check(report, "labels_present", "output", n > 0, f"{n} vertex labels")
    if n == 0:
        return report

    background_share = float((labels == 0).mean())
    report.metrics["background_share"] = background_share
    _check(report, "background_share", "output",
           t.min_background_share <= background_share <= t.max_background_share,
           f"{background_share:.1%} background/gingiva",
           background_share,
           f"{t.min_background_share:.0%}..{t.max_background_share:.0%}")

    teeth = sorted(set(labels.tolist()) - {0})
    report.metrics["tooth_count"] = float(len(teeth))
    _check(report, "tooth_count", "output",
           t.min_teeth <= len(teeth) <= t.max_teeth,
           f"{len(teeth)} teeth found: {teeth}", float(len(teeth)),
           f"{t.min_teeth}..{t.max_teeth}")

    valid = VALID_FDI.get(jaw or "", frozenset())
    invalid = [x for x in teeth if x not in valid]
    _check(report, "fdi_valid_for_jaw", "output", not invalid,
           f"invalid FDI for jaw={jaw!r}: {invalid}" if invalid
           else f"all FDI labels valid for {jaw}",
           threshold=f"FDI in {sorted(valid)}")

    if instances is not None:
        inst = np.asarray(instances).ravel()
        duplicate = False
        detail = "each FDI label maps to one instance"
        if len(inst) == n:
            for tooth in teeth:
                ids = set(inst[labels == tooth].tolist()) - {0}
                if len(ids) > 1:
                    duplicate = True
                    detail = f"FDI {tooth} has {len(ids)} instances"
                    break
            if not duplicate:
                for iid in sorted(set(inst.tolist()) - {0}):
                    fdis = set(labels[inst == iid].tolist()) - {0}
                    if len(fdis) > 1:
                        duplicate = True
                        detail = f"instance {iid} has FDI labels {sorted(fdis)}"
                        break
        else:
            duplicate = True
            detail = f"instances length {len(inst)} != labels length {n}"
        _check(report, "duplicate_identities", "output", not duplicate, detail)
    else:
        report.checks.append(QcCheck(
            "duplicate_identities", "output", "skipped",
            "instance ids not supplied"))

    sizes = {tooth: int((labels == tooth).sum()) for tooth in teeth}
    if sizes:
        median = float(np.median(list(sizes.values())))
        outliers = {k: v for k, v in sizes.items()
                    if not (t.tooth_size_ratio_min * median <= v
                            <= t.tooth_size_ratio_max * median)}
        report.metrics["median_tooth_vertices"] = median
        _check(report, "relative_tooth_size", "output", not outliers,
               f"size outliers vs median {median:.0f}: {outliers}" if outliers
               else "tooth sizes plausible relative to median",
               threshold=f"{t.tooth_size_ratio_min}x..{t.tooth_size_ratio_max}x median")

    if faces is not None and len(np.asarray(faces)):
        f = np.asarray(faces, dtype=np.int64)
        fragmented = {}
        for tooth in teeth:
            mask = labels == tooth
            roots = _components(n, f, vertex_mask=mask)
            _, counts = np.unique(roots[mask], return_counts=True)
            largest = counts.max() / mask.sum()
            if largest < t.min_tooth_largest_component_share:
                fragmented[tooth] = (len(counts), round(float(largest), 3))
        _check(report, "tooth_fragmentation", "output", not fragmented,
               f"fragmented teeth (components, largest share): {fragmented}"
               if fragmented else "each tooth is a single component",
               threshold=f"largest component >= "
                         f"{t.min_tooth_largest_component_share:.0%}")
    else:
        report.checks.append(QcCheck(
            "tooth_fragmentation", "output", "skipped",
            "mesh faces not supplied"))
    return report


def full_qc(vertices, faces, jaw: Optional[str], labels=None, instances=None,
            preprocessing: Optional[dict] = None,
            thresholds: QcThresholds = QcThresholds()) -> QcReport:
    """Run all supplied stages and merge into one report/route decision."""
    report = intake_qc(vertices, faces, jaw, thresholds)
    if preprocessing is not None:
        report.merge(preprocessing_qc(thresholds=thresholds, **preprocessing))
    if labels is not None:
        report.merge(output_qc(labels, jaw, faces=faces,
                               instances=instances, thresholds=thresholds))
    if report.route == "manual":
        logger.warning("Input-QC gate routing to MANUAL: %s", report.reasons)
    return report


def load_mesh_arrays(file_path: str):
    """Load (vertices, faces) via trimesh when available (production).

    Kept lazy so importing this module never requires the heavy stack.
    Raises on failure — callers decide warn vs enforce behaviour.
    """
    import trimesh  # local import: production dependency, stubbed in tests

    mesh = trimesh.load(file_path, force="mesh")
    return np.asarray(mesh.vertices, dtype=float), np.asarray(mesh.faces)
