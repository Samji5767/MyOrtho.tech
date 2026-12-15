"""Segmentation input-QC gate tests.

Synthetic arch fixture + deliberately corrupted variants, mirroring the
2026-12-15 GUTooth CPU failure (non-manifold re-export, 7.1% isolated
vertices, simplification miss, 24.4% coverage, ~88% background).
Thresholds were also calibrated against the 48 synthetic Own Dataset v0
arches (all pass intake+output) and the challenge sample scan
(0EJBIPTC_lower.obj fails isolated_vertices + euler_characteristic);
dataset files are not copied into the repo.
"""
import numpy as np
import pytest

from src.input_qc import (
    QcThresholds,
    full_qc,
    intake_qc,
    output_qc,
    preprocessing_qc,
)

UPPER_TEETH = list(range(11, 19)) + list(range(21, 29))


def make_arch(n_theta=70, n_r=20):
    """U-shaped arch sheet: single component, consistent winding.

    Extents ~63 x 45 x 12 mm. Labels: 14 upper teeth by angular sector,
    background on inner/outer rows (~20% background).
    """
    thetas = np.linspace(-1.4, 1.4, n_theta)
    radii = np.linspace(18.0, 32.0, n_r)
    verts = []
    for r in radii:
        for th in thetas:
            z = 12.0 * (1.0 - ((r - 25.0) / 7.0) ** 2)
            verts.append([r * np.sin(th), r * np.cos(th), z])
    verts = np.array(verts)
    faces = []
    for i in range(n_r - 1):
        for j in range(n_theta - 1):
            a = i * n_theta + j
            b, c, d = a + 1, a + n_theta, a + n_theta + 1
            faces.append([a, c, b])
            faces.append([b, c, d])
    faces = np.array(faces)
    labels = np.zeros(len(verts), dtype=int)
    instances = np.zeros(len(verts), dtype=int)
    for i, r in enumerate(radii):
        for j, th in enumerate(thetas):
            if 20.0 <= r <= 30.0:
                sector = min(int((th + 1.4) / 2.8 * 14), 13)
                labels[i * n_theta + j] = UPPER_TEETH[sector]
                instances[i * n_theta + j] = sector + 1
    return verts, faces, labels, instances


@pytest.fixture(scope="module")
def arch():
    return make_arch()


def failed_names(report):
    return {c.name for c in report.failures}


# ── clean arch passes everything ─────────────────────────────────────────────

def test_clean_arch_passes_intake(arch):
    v, f, _, _ = arch
    report = intake_qc(v, f, "upper")
    assert report.route == "proceed", report.reasons


def test_clean_output_passes(arch):
    v, f, labels, instances = arch
    report = output_qc(labels, "upper", faces=f, instances=instances)
    assert report.route == "proceed", report.reasons
    assert report.metrics["tooth_count"] == 14


def test_full_qc_clean_proceeds(arch):
    v, f, labels, instances = arch
    report = full_qc(
        v, f, "upper", labels=labels, instances=instances,
        preprocessing=dict(
            simplification_target_faces=16000,
            simplification_achieved_faces=15800,
            coverage_share=0.92,
            vertex_order=np.arange(len(v)),
            original_vertex_count=len(v),
        ),
    )
    assert report.route == "proceed", report.reasons
    d = report.to_dict()
    assert d["route"] == "proceed" and d["metrics"]["vertex_count"] == len(v)


# ── intake corruptions fail the right check ──────────────────────────────────

def test_isolated_vertices_fail(arch):
    v, f, _, _ = arch
    extra = np.random.default_rng(0).normal(0, 1, size=(200, 3)) + [0, 25, 5]
    report = intake_qc(np.vstack([v, extra]), f, "upper")
    assert "isolated_vertices" in failed_names(report)
    assert report.route == "manual"


def test_flipped_winding_fails(arch):
    v, f, _, _ = arch
    flipped = f.copy()
    flipped[::2] = flipped[::2][:, ::-1]  # flip every second face
    report = intake_qc(v, flipped, "upper")
    assert "winding_consistency" in failed_names(report)


def test_nonmanifold_fails(arch):
    v, f, _, _ = arch
    dup = np.vstack([f, f[: len(f) // 2]])  # edges shared by 3-4 faces
    report = intake_qc(v, dup, "upper")
    assert "manifold_edges" in failed_names(report)
    assert "duplicate_faces" in failed_names(report)


def test_wrong_scale_fails(arch):
    v, f, _, _ = arch
    report = intake_qc(v * 10.0, f, "upper")  # centimetres-as-millimetres
    assert "arch_scale" in failed_names(report)
    report = intake_qc(v * 0.001, f, "upper")  # metres
    assert "arch_scale" in failed_names(report)


def test_orientation_flagged_not_guessed(arch):
    v, f, _, _ = arch
    sideways = v[:, [2, 1, 0]]  # z becomes the largest extent
    report = intake_qc(sideways, f, "upper")
    assert "orientation" in failed_names(report)


def test_undeclared_jaw_fails(arch):
    v, f, _, _ = arch
    assert "jaw_declared" in failed_names(intake_qc(v, f, None))
    assert "jaw_declared" in failed_names(intake_qc(v, f, "both"))


def test_nan_coordinates_fail(arch):
    v, f, _, _ = arch
    bad = v.copy()
    bad[0, 0] = np.nan
    assert "finite_coordinates" in failed_names(intake_qc(bad, f, "upper"))


def test_tiny_mesh_fails(arch):
    v, f, _, _ = arch
    report = intake_qc(v[:100], f[:50], "upper")
    assert "vertex_count" in failed_names(report)


# ── preprocessing stage ──────────────────────────────────────────────────────

def test_simplification_miss_fails():
    # The observed GUTooth failure: 28,958 achieved vs 16,000 target.
    report = preprocessing_qc(simplification_target_faces=16000,
                              simplification_achieved_faces=28958)
    assert "simplification_target" in failed_names(report)
    assert report.route == "manual"


def test_low_coverage_fails():
    # The observed GUTooth failure: 24.4% valid unwrapped pixels.
    report = preprocessing_qc(coverage_share=0.244)
    assert "input_coverage" in failed_names(report)


def test_vertex_order_break_fails():
    order = np.arange(100)
    order[10] = order[11]  # duplicate, one vertex lost
    report = preprocessing_qc(vertex_order=order, original_vertex_count=100)
    assert "vertex_order_preserved" in failed_names(report)


def test_unsupplied_preprocessing_is_skipped_not_passed():
    report = preprocessing_qc()
    assert {c.status for c in report.checks} == {"skipped"}
    assert report.route == "proceed"  # skipped != failed, but visible


# ── output sanity corruptions ────────────────────────────────────────────────

def test_background_heavy_output_fails(arch):
    _, f, labels, _ = arch
    bad = np.where(np.random.default_rng(1).random(len(labels)) < 0.88, 0, labels)
    report = output_qc(bad, "upper", faces=f)
    assert "background_share" in failed_names(report)


def test_invalid_fdi_for_jaw_fails(arch):
    _, f, labels, _ = arch
    bad = labels.copy()
    bad[bad == 11] = 31  # lower-jaw tooth in an upper scan
    report = output_qc(bad, "upper", faces=f)
    assert "fdi_valid_for_jaw" in failed_names(report)


def test_fragmented_tooth_fails(arch):
    _, f, labels, _ = arch
    bad = labels.copy()
    idx = np.where(bad == 21)[0]
    bad[idx[::2]] = 0  # checkerboard the tooth into fragments
    report = output_qc(bad, "upper", faces=f)
    assert "tooth_fragmentation" in failed_names(report)


def test_duplicate_identity_fails(arch):
    _, f, labels, instances = arch
    bad_inst = instances.copy()
    idx = np.where(labels == 11)[0]
    bad_inst[idx[len(idx) // 2:]] = 99  # FDI 11 split across two instances
    report = output_qc(labels, "upper", faces=f, instances=bad_inst)
    assert "duplicate_identities" in failed_names(report)


def test_too_few_teeth_fails(arch):
    _, f, labels, _ = arch
    bad = np.where(np.isin(labels, UPPER_TEETH[4:]), 0, labels)
    report = output_qc(bad, "upper", faces=f)
    assert "tooth_count" in failed_names(report)


def test_oversized_tooth_fails(arch):
    _, f, labels, _ = arch
    bad = labels.copy()
    bad[np.isin(bad, UPPER_TEETH[1:8])] = 11  # one giant tooth
    report = output_qc(bad, "upper", faces=f)
    assert "relative_tooth_size" in failed_names(report)


def test_empty_labels_fail():
    report = output_qc([], "upper")
    assert report.route == "manual"
    assert "labels_present" in failed_names(report)


def test_thresholds_are_configurable(arch):
    v, f, _, _ = arch
    strict = QcThresholds(max_isolated_vertex_share=0.0)
    extra = np.array([[0.0, 25.0, 5.0]])
    report = intake_qc(np.vstack([v, extra]), f, "upper", thresholds=strict)
    assert "isolated_vertices" in failed_names(report)
