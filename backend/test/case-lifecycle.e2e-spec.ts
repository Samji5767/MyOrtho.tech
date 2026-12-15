/**
 * End-to-end case lifecycle tests (tracker #5).
 *
 * Conceptual lifecycle from the roadmap:
 *   intake -> scan_ready -> treatment_planning -> doctor_approved
 *          -> manufacturing -> delivered -> archived
 *
 * Actual statuses enforced by WorkflowService (src/workflow/workflow.service.ts):
 *   draft -> scan_review -> segmentation -> planning -> clinical_review
 *         -> approved -> active_treatment -> monitoring -> retention
 *         -> completed -> archived        (cancelled/archived are exits)
 * There are no 'intake' / 'scan_ready' / 'doctor_approved' / 'manufacturing' /
 * 'delivered' case statuses; doctor approval is a flag on the treatment plan
 * (treatment_plans.doctor_approval) plus the clinical_review -> approved
 * case transition.
 *
 * HOW THIS RUNS / LIMITATION
 * No test database is available in this repo: the existing e2e suite either
 * skips without DATABASE_URL (test/smoke.e2e-spec.ts) or boots a controller
 * with a mock PG pool (test/health.e2e-spec.ts, test/auth-me.e2e-spec.ts).
 * Following that pattern, this suite drives the REAL services
 * (Workflow, Segmentation, TreatmentPlans, AlignerGeneration,
 * ManufacturePrep, Manufacturing) against a stateful in-memory fake of the
 * pg Pool. The fake pattern-matches the SQL each service issues and applies
 * the same state changes Postgres would (including the CASE expression in
 * segmentation review and ON CONFLICT behaviour in generation-plan upsert),
 * and throws on any SQL it does not recognise so service changes surface
 * here instead of silently passing.
 * What this does NOT verify: Postgres itself (case_status enum, FK/unique
 * constraints, jsonb operators, transaction isolation), HTTP routing/guards,
 * and the AI engine. A DATABASE_URL-backed run against a disposable Postgres
 * is still needed for those layers.
 *
 * FIXTURES
 * All mesh data is generated in-test: a tiny synthetic binary STL
 * (tetrahedron, 4 triangles) packed into a hand-built stored ZIP. No
 * patient, Teeth3DS, GUTooth or Fast-TGCN data is used. Production
 * segmentation stays MANUAL; the segmentation job here starts in
 * 'review_required', which is the state manual/fallback results land in.
 *
 * KNOWN GAPS
 * The final describe block characterises places where the stated rule
 * "manufacturing export is impossible before doctor approval" is NOT
 * enforced by the current code. Those tests assert today's behaviour so the
 * gap is executable evidence; when a gate is added they will fail and must
 * be flipped to assert the blocked behaviour (see the it.todo entries).
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { BadRequestException, ForbiddenException, ServiceUnavailableException } from '@nestjs/common';

// ManufacturePrepService / AlignerGenerationService read UPLOADS_DIR at
// module load, so point it at a temp sandbox before requiring them.
const UPLOADS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'myortho-e2e-uploads-'));
process.env.UPLOADS_DIR = UPLOADS_DIR;

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { WorkflowService } = require('../src/workflow/workflow.service');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { SegmentationService } = require('../src/segmentation/segmentation.service');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { TreatmentPlansService } = require('../src/treatment-plans/treatment-plans.service');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { AlignerGenerationService } = require('../src/aligner-generation/aligner-generation.service');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { ManufacturePrepService } = require('../src/manufacture-prep/manufacture-prep.service');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { ManufacturingService } = require('../src/manufacturing/manufacturing.service');

const ORG_ID = 'org-lifecycle-e2e';
const CASE_ID = 'case-lifecycle-e2e';
const PLAN_ID = 'plan-lifecycle-e2e';
const JOB_ID = 'seg-job-lifecycle-e2e';
const STAGE_ID = 'stage-lifecycle-e2e';
const DOCTOR = { id: 'user-doctor-e2e', role: 'orthodontist', email: 'doctor@example.test' };
const DENTIST = { id: 'user-dentist-e2e', role: 'dentist', email: 'dentist@example.test' };
const LAB = { id: 'user-lab-e2e', role: 'lab_technician', email: 'lab@example.test' };

// ─── Synthetic mesh fixture (generated in-test, no external data) ────────────

/** Binary STL of a tetrahedron: 80-byte header + uint32 count + 4 facets. */
function syntheticStl(): Buffer {
  const verts: [number, number, number][] = [
    [0, 0, 0], [10, 0, 0], [5, 8, 0], [5, 3, 7],
  ];
  const faces: [number, number, number][] = [[0, 2, 1], [0, 1, 3], [1, 2, 3], [2, 0, 3]];
  const buf = Buffer.alloc(84 + faces.length * 50);
  buf.write('Synthetic tetrahedron generated in-test for MyOrtho lifecycle e2e', 0, 'ascii');
  buf.writeUInt32LE(faces.length, 80);
  faces.forEach((face, i) => {
    const off = 84 + i * 50;
    // facet normal left as 0,0,0 (valid STL; readers recompute)
    face.forEach((v, j) => {
      buf.writeFloatLE(verts[v][0], off + 12 + j * 12);
      buf.writeFloatLE(verts[v][1], off + 16 + j * 12);
      buf.writeFloatLE(verts[v][2], off + 20 + j * 12);
    });
  });
  return buf;
}

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buf) {
    crc ^= byte;
    for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Minimal stored (uncompressed) ZIP containing one file. */
function storedZip(fileName: string, data: Buffer): Buffer {
  const name = Buffer.from(fileName, 'utf8');
  const crc = crc32(data);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(name.length, 28);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + name.length, 12);
  end.writeUInt32LE(local.length + name.length + data.length, 16);
  return Buffer.concat([local, name, data, central, name, end]);
}

/** Write the synthetic stage-model ZIP inside the uploads sandbox. */
function writeStageFixture(): { zipPath: string; stl: Buffer; zip: Buffer } {
  const stl = syntheticStl();
  const zip = storedZip('stage_001.stl', stl);
  const dir = path.join(UPLOADS_DIR, 'cases', CASE_ID);
  fs.mkdirSync(dir, { recursive: true });
  const zipPath = path.join(dir, `aligner_plan_${PLAN_ID}.zip`);
  fs.writeFileSync(zipPath, zip);
  return { zipPath, stl, zip };
}

// ─── Stateful fake pg Pool ────────────────────────────────────────────────────

interface FakeState {
  caseStatus: string;
  doctorApproval: boolean;
  simulatedStages: boolean;
  segStatus: string;
  reviewDecision: string | null;
  segments: Map<number, Record<string, unknown>>;
  genPlan: Record<string, unknown> | null;
  events: { fromStatus: string | null; toStatus: string }[];
  corrections: Record<string, unknown>[];
  exports: Record<string, unknown>[];
  printJobs: Record<string, unknown>[];
}

function segJobRow(state: FakeState): Record<string, unknown> {
  return {
    id: JOB_ID, case_id: CASE_ID, organization_id: ORG_ID, scan_id: 'scan-e2e',
    model_type: 'cpu', arch: 'upper', status: state.segStatus, progress: 100,
    tooth_count: state.segments.size, result_summary: null, error_message: null,
    ai_version: 'manual', started_at: new Date(), completed_at: new Date(),
    submitted_by_email: DOCTOR.email, review_decision: state.reviewDecision,
    review_note: null, reviewed_by: null, reviewed_by_email: null,
    reviewed_at: null, created_at: new Date(),
  };
}

function makeHarness() {
  const state: FakeState = {
    caseStatus: 'draft',
    doctorApproval: false,
    simulatedStages: false,
    segStatus: 'review_required',
    reviewDecision: null,
    segments: new Map([
      [11, { id: 'seg-11', job_id: JOB_ID, case_id: CASE_ID, tooth_number: 11, universal_number: 8, label: 'Upper Right Central Incisor', arch: 'upper', confidence: '0.90', mesh_path: path.join(UPLOADS_DIR, 'tooth_fdi_11.stl'), version: 1, created_at: new Date() }],
      [21, { id: 'seg-21', job_id: JOB_ID, case_id: CASE_ID, tooth_number: 21, universal_number: 9, label: 'Upper Left Central Incisor', arch: 'upper', confidence: '0.88', mesh_path: path.join(UPLOADS_DIR, 'tooth_fdi_21.stl'), version: 1, created_at: new Date() }],
    ]),
    genPlan: null,
    events: [],
    corrections: [],
    exports: [],
    printJobs: [],
  };
  const audit = { log: jest.fn(async () => undefined) };
  let exportSeq = 0;
  let jobSeq = 0;

  const query = jest.fn(async (sqlRaw: string, params: unknown[] = []) => {
    const sql = sqlRaw.replace(/\s+/g, ' ').trim();
    const done = (rows: Record<string, unknown>[] = []) => ({ rows, rowCount: rows.length });

    if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return done();

    // Workflow
    if (sql.startsWith('INSERT INTO workflow_events')) {
      state.events.push({ fromStatus: params[1] as string, toStatus: params[2] as string });
      return done();
    }
    if (sql.includes('FROM workflow_events')) {
      return done(state.events.map((e, i) => ({
        id: `evt-${i}`, fromStatus: e.fromStatus, toStatus: e.toStatus,
        actorId: DOCTOR.id, actorRole: DOCTOR.role, notes: null,
        createdAt: new Date(), actorName: null, actorEmail: DOCTOR.email,
      })));
    }
    if (sql.includes('SELECT status FROM cases') && sql.includes('FOR UPDATE')) {
      return params[0] === CASE_ID && params[1] === ORG_ID
        ? done([{ status: state.caseStatus }]) : done();
    }
    if (sql.startsWith('UPDATE cases SET status')) {
      state.caseStatus = params[0] as string;
      return { rows: [], rowCount: 1 };
    }

    // Case ownership checks (segmentation / treatment-plans join patients;
    // manufacture-prep checks cases.organization_id directly)
    if (sql.startsWith('SELECT c.id FROM cases c') && sql.includes('JOIN patients p')) {
      return params[0] === CASE_ID && params[1] === ORG_ID ? done([{ id: CASE_ID }]) : done();
    }
    if (sql.startsWith('SELECT id FROM cases WHERE id = $1 AND organization_id = $2')) {
      return params[0] === CASE_ID && params[1] === ORG_ID ? done([{ id: CASE_ID }]) : done();
    }

    // Segmentation review / relabel
    if (sql.startsWith('SELECT status FROM segmentation_jobs')) {
      return done([{ status: state.segStatus }]);
    }
    if (sql.startsWith('UPDATE segmentation_jobs') && sql.includes('review_decision')) {
      const decision = params[2] as string;
      state.reviewDecision = decision;
      // Mirrors: status = CASE WHEN decision='approved' AND status='review_required'
      //          THEN 'completed' ELSE status END
      if (decision === 'approved' && state.segStatus === 'review_required') {
        state.segStatus = 'completed';
      }
      const row = segJobRow(state);
      row.review_note = params[3];
      row.reviewed_by = params[4];
      row.reviewed_at = new Date();
      return done([row]);
    }
    if (sql.startsWith('SELECT tooth_number, mesh_path FROM tooth_segments')) {
      const wanted = [params[1] as number, params[2] as number];
      return done(wanted.filter((f) => state.segments.has(f))
        .map((f) => ({ tooth_number: f, mesh_path: state.segments.get(f)!.mesh_path })));
    }
    if (sql.startsWith('UPDATE tooth_segments SET tooth_number')) {
      const [, fromFdi, toFdi, universal, label, arch, meshPath] = params as
        [string, number, number, number, string, string, string | null];
      const seg = state.segments.get(fromFdi)!;
      state.segments.delete(fromFdi);
      Object.assign(seg, {
        tooth_number: toFdi, universal_number: universal, label, arch,
        mesh_path: meshPath ?? seg.mesh_path, version: (seg.version as number) + 1,
      });
      state.segments.set(toFdi, seg);
      return done([seg]);
    }
    if (sql.startsWith('INSERT INTO segmentation_corrections')) {
      state.corrections.push({ params });
      return done([{ id: `corr-${state.corrections.length}` }]);
    }

    // Treatment plan doctor approval
    if (sql.includes('FROM aligner_stages') && sql.includes('_is_simulated')) {
      return state.simulatedStages ? done([{ id: STAGE_ID }]) : done();
    }
    if (sql.startsWith('UPDATE treatment_plans') && sql.includes('doctor_approval = true')) {
      if (state.doctorApproval) return done(); // WHERE doctor_approval = false
      state.doctorApproval = true;
      return done([{ id: PLAN_ID, doctor_approval: true, approved_at: new Date() }]);
    }

    // Aligner generation
    if (sql.includes('FROM treatment_plans tp') && sql.includes('JOIN cases c')) {
      return params[0] === PLAN_ID && params[1] === CASE_ID && params[2] === ORG_ID
        ? done([{ id: PLAN_ID }]) : done();
    }
    if (sql.startsWith('SELECT * FROM movement_prescriptions')) {
      return done([{
        tooth_number: 11, translation_mesial_mm: 0.5, translation_distal_mm: 0,
        translation_buccal_mm: 0.25, translation_lingual_mm: 0, rotation_deg: 4,
        torque_deg: 0, tip_mesial_deg: 0, tip_distal_deg: 0, intrusion_mm: 0,
        extrusion_mm: 0, mesialization_mm: 0, distalization_mm: 0,
        expansion_mm: 0, constriction_mm: 0,
      }]);
    }
    if (sql.startsWith('SELECT id FROM aligner_generation_plans')) {
      return state.genPlan ? done([{ id: state.genPlan.id }]) : done();
    }
    if (sql.startsWith('DELETE FROM aligner_stage_allocations')) return done();
    if (sql.startsWith('INSERT INTO aligner_generation_plans')) {
      // ON CONFLICT (plan_id) DO UPDATE ... status='draft': columns not named
      // in the upsert (stl_export_ready / stl_export_path) keep prior values.
      const prior = state.genPlan;
      state.genPlan = {
        id: 'gen-plan-e2e', plan_id: params[0], organization_id: params[1],
        total_active_stages: params[2], passive_aligner_count: params[3],
        retention_stage_count: params[4], aligner_change_weeks: params[5],
        staging_strategy: params[6], attachment_start_stage: params[7],
        attachment_end_stage: params[8],
        ipr_stage_schedule: JSON.parse(params[9] as string),
        elastic_stage_schedule: JSON.parse(params[10] as string),
        stage_allocations: JSON.parse(params[11] as string),
        estimated_total_weeks: params[12], generated_by: params[13],
        status: 'draft', notes: null, approved_by: null, approved_at: null,
        generated_at: new Date(),
        stl_export_ready: prior?.stl_export_ready ?? false,
        stl_export_path: prior?.stl_export_path ?? null,
      };
      return done([state.genPlan]);
    }
    if (sql.startsWith('INSERT INTO aligner_stage_allocations')) return done();
    if (sql.startsWith('UPDATE aligner_generation_plans') && sql.includes("status='approved'")) {
      if (!state.genPlan) return done();
      state.genPlan.status = 'approved';
      state.genPlan.approved_by = params[0];
      state.genPlan.approved_at = new Date();
      return done([state.genPlan]);
    }
    if (sql.startsWith('UPDATE aligner_generation_plans') && sql.includes('stl_export_ready=true')) {
      if (!state.genPlan) return done();
      state.genPlan.stl_export_ready = true;
      state.genPlan.stl_export_path = params[0];
      state.genPlan.status = 'manufacturing';
      return done([state.genPlan]);
    }
    if (sql.includes('FROM aligner_generation_plans agp')) {
      // ManufacturePrepService plan lookup (aliases status AS gen_status)
      return state.genPlan
        ? done([{ ...state.genPlan, gen_status: state.genPlan.status }]) : done();
    }
    if (sql.startsWith('SELECT * FROM aligner_generation_plans')) {
      return state.genPlan ? done([state.genPlan]) : done();
    }

    // Manufacturing export + print jobs
    if (sql.startsWith('INSERT INTO manufacture_exports')) {
      const row: Record<string, unknown> = {
        id: `export-${++exportSeq}`, case_id: params[0], treatment_plan_id: params[1],
        organization_id: params[2], export_format: params[3], export_type: params[4],
        stage_range_from: params[5], stage_range_to: params[6], status: params[7],
        error_message: params[8], file_path: params[9], file_size_bytes: params[10],
        manifest: JSON.parse(params[11] as string), generated_by: params[12],
        generated_by_email: LAB.email, generated_at: new Date(),
        completed_at: params[7] === 'completed' ? new Date() : null,
        created_at: new Date(),
      };
      state.exports.push(row);
      return done([row]);
    }
    if (sql.includes('SELECT tp.doctor_approval')) {
      return params[0] === STAGE_ID && params[1] === ORG_ID
        ? done([{ doctor_approval: state.doctorApproval }]) : done();
    }
    if (sql.startsWith('SELECT id FROM printers')) return done();
    if (sql.startsWith('INSERT INTO print_jobs')) {
      const row = { id: `print-job-${++jobSeq}`, status: 'queued', created_at: new Date() };
      state.printJobs.push(row);
      return done([row]);
    }

    throw new Error(`FakePool: unhandled SQL (service changed?): ${sql.slice(0, 160)}`);
  });

  const pool = {
    query,
    connect: jest.fn(async () => ({ query, release: jest.fn() })),
  };

  const workflow = new WorkflowService(pool, audit);
  return {
    state, audit, pool, workflow,
    segmentation: new SegmentationService(pool, audit),
    treatmentPlans: new TreatmentPlansService(pool, workflow),
    alignerGen: new AlignerGenerationService(pool),
    manufacturePrep: new ManufacturePrepService(pool),
    manufacturing: new ManufacturingService(pool),
    transition: (toStatus: string, actor = DOCTOR) => workflow.transition({
      caseId: CASE_ID, toStatus, actorId: actor.id, actorRole: actor.role,
      orgId: ORG_ID, actorEmail: actor.email,
    }),
    seedGenPlan: (overrides: Record<string, unknown> = {}) => {
      state.genPlan = {
        id: 'gen-plan-e2e', plan_id: PLAN_ID, organization_id: ORG_ID,
        total_active_stages: 10, passive_aligner_count: 2, retention_stage_count: 3,
        aligner_change_weeks: 2, staging_strategy: 'balanced',
        attachment_start_stage: 3, attachment_end_stage: 8,
        ipr_stage_schedule: [], elastic_stage_schedule: [], stage_allocations: [],
        estimated_total_weeks: 20, generated_by: DOCTOR.id, status: 'draft',
        notes: null, approved_by: null, approved_at: null, generated_at: new Date(),
        stl_export_ready: false, stl_export_path: null, ...overrides,
      };
      return state.genPlan;
    },
  };
}

afterAll(() => {
  fs.rmSync(UPLOADS_DIR, { recursive: true, force: true });
});

// ─── Happy path ───────────────────────────────────────────────────────────────

describe('Case lifecycle — happy path (draft to archived)', () => {
  it('walks intake, scan review, segmentation sign-off, planning, doctor approval, manufacturing export, treatment and archive', async () => {
    const h = makeHarness();
    const { zipPath, stl, zip } = writeStageFixture();
    // Fixture sanity: real binary STL, 4 triangles, inside the ZIP.
    expect(stl.readUInt32LE(80)).toBe(4);
    expect(stl.length).toBe(84 + 4 * 50);
    expect(zip.subarray(0, 2).toString()).toBe('PK');
    expect(h.state.caseStatus).toBe('draft'); // intake

    // Scan received -> scan review -> segmentation (MANUAL result pending sign-off)
    await h.transition('scan_review');
    await h.transition('segmentation');
    expect(h.state.segStatus).toBe('review_required');

    // Manual correction: segment labelled FDI 11 is really FDI 12.
    const relabelled = await h.segmentation.updateSegment(
      CASE_ID, ORG_ID, JOB_ID, 11, { newToothNumber: 12 }, DOCTOR.id,
    );
    expect(relabelled.toothNumber).toBe(12);
    expect(relabelled.label).toBe('Upper Right Lateral Incisor');
    // Mesh identity pinned to the original file, correction recorded.
    expect(relabelled.meshPath).toContain('tooth_fdi_11.stl');
    expect(h.state.corrections).toHaveLength(1);

    // Clinical sign-off resolves review_required -> completed.
    const reviewed = await h.segmentation.reviewJob(
      CASE_ID, ORG_ID, DOCTOR.id, JOB_ID, 'approved', 'Labels verified', DOCTOR.email,
    );
    expect(reviewed.status).toBe('completed');
    expect(reviewed.reviewDecision).toBe('approved');
    expect(h.audit.log).toHaveBeenCalledWith(expect.objectContaining({
      action: 'segmentation.review.approved', resourceId: JOB_ID,
    }));

    // Treatment planning
    await h.transition('planning');

    // Manufacturing is not reachable yet: no generation plan, no doctor approval.
    const earlyExport = await h.manufacturePrep.createExport(CASE_ID, ORG_ID, LAB.id, {
      exportFormat: 'zip', exportType: 'stage_models', treatmentPlanId: PLAN_ID,
    });
    expect(earlyExport.status).toBe('failed');
    expect(earlyExport.hasFile).toBe(false);
    expect(earlyExport.errorMessage).toMatch(/aligner generation/i);
    await expect(
      h.manufacturing.createJob(ORG_ID, LAB.id, { stageId: STAGE_ID }, LAB.email),
    ).rejects.toThrow(/not been approved by a doctor/i);
    expect(h.state.printJobs).toHaveLength(0);

    // Doctor approval of the treatment plan advances planning -> clinical_review.
    const approvedPlan = await h.treatmentPlans.approvePlan(
      PLAN_ID, CASE_ID, ORG_ID, DOCTOR.id, DOCTOR.role, DOCTOR.email, 'Dr E2E signature',
    );
    expect(approvedPlan.doctorApproval).toBe(true);
    expect(h.state.caseStatus).toBe('clinical_review');

    // Case approval is a separate, permission-gated transition.
    await expect(h.transition('approved', DENTIST)).rejects.toThrow(ForbiddenException);
    await h.transition('approved', DOCTOR);
    expect(h.state.caseStatus).toBe('approved');

    // Aligner generation plan: draft -> approved -> STL ready (manufacturing).
    const gen = await h.alignerGen.generate(CASE_ID, ORG_ID, DOCTOR.id, PLAN_ID, {});
    expect(gen.status).toBe('draft');
    expect(gen.stlExportReady).toBe(false);
    await expect(h.alignerGen.generateStl(CASE_ID, ORG_ID, PLAN_ID))
      .rejects.toThrow(ServiceUnavailableException);

    const genApproved = await h.alignerGen.approvePlan(CASE_ID, ORG_ID, DOCTOR.id, PLAN_ID);
    expect(genApproved.status).toBe('approved');
    const genReady = await h.alignerGen.markStlReady(CASE_ID, ORG_ID, PLAN_ID, zipPath);
    expect(genReady.status).toBe('manufacturing');
    expect(genReady.stlExportReady).toBe(true);

    // Manufacturing export now completes against the verified fixture file.
    const exported = await h.manufacturePrep.createExport(CASE_ID, ORG_ID, LAB.id, {
      exportFormat: 'zip', exportType: 'stage_models', treatmentPlanId: PLAN_ID,
    });
    expect(exported.status).toBe('completed');
    expect(exported.hasFile).toBe(true);
    expect(exported.fileSizeBytes).toBe(zip.length);
    expect(exported.manifest.file.sizeBytes).toBe(zip.length);

    // Print job queues now that the plan is doctor-approved.
    const printJob = await h.manufacturing.createJob(
      ORG_ID, LAB.id, { stageId: STAGE_ID }, LAB.email,
    );
    expect(printJob.status).toBe('queued');

    // Treatment, retention, completion, archive (delivered -> archived).
    await h.transition('active_treatment');
    await h.transition('monitoring');
    await h.transition('retention');
    await h.transition('completed');
    await h.transition('archived');
    expect(h.state.caseStatus).toBe('archived');

    // Full audited history, in order.
    const history = await h.workflow.getHistory(CASE_ID);
    expect(history.map((e: { toStatus: string }) => e.toStatus)).toEqual([
      'scan_review', 'segmentation', 'planning', 'clinical_review', 'approved',
      'active_treatment', 'monitoring', 'retention', 'completed', 'archived',
    ]);
    expect(h.audit.log).toHaveBeenCalledWith(expect.objectContaining({
      action: 'case.status.approved', resourceId: CASE_ID,
    }));

    // Archived is terminal.
    await expect(h.transition('draft')).rejects.toThrow(BadRequestException);
    expect(h.state.caseStatus).toBe('archived');
  });
});

// ─── Invalid transitions ──────────────────────────────────────────────────────

describe('Case lifecycle — invalid transitions are rejected', () => {
  const INVALID: [string, string][] = [
    ['draft', 'segmentation'],          // must pass scan_review first
    ['draft', 'planning'],
    ['draft', 'approved'],              // no skipping to doctor approval
    ['draft', 'active_treatment'],
    ['scan_review', 'planning'],        // segmentation cannot be skipped
    ['scan_review', 'approved'],
    ['segmentation', 'clinical_review'],// planning cannot be skipped
    ['segmentation', 'approved'],
    ['planning', 'approved'],           // must pass clinical_review
    ['planning', 'active_treatment'],
    ['clinical_review', 'active_treatment'], // approval cannot be skipped
    ['approved', 'completed'],          // treatment cannot be skipped
    ['approved', 'planning'],
    ['active_treatment', 'approved'],
    ['completed', 'active_treatment'],
    ['archived', 'draft'],
    ['cancelled', 'draft'],
    ['cancelled', 'archived'],
    // Roadmap/conceptual names are not real statuses:
    ['draft', 'intake'],
    ['draft', 'scan_ready'],
    ['planning', 'doctor_approved'],
    ['approved', 'manufacturing'],
    ['active_treatment', 'delivered'],
  ];

  it.each(INVALID)('%s -> %s is rejected and leaves status unchanged', async (from, to) => {
    const h = makeHarness();
    h.state.caseStatus = from;
    await expect(h.transition(to)).rejects.toThrow(BadRequestException);
    expect(h.state.caseStatus).toBe(from);
    expect(h.state.events).toHaveLength(0);
  });

  it('only roles with cases:approve can move clinical_review -> approved', async () => {
    const h = makeHarness();
    h.state.caseStatus = 'clinical_review';
    await expect(h.transition('approved', DENTIST)).rejects.toThrow(ForbiddenException);
    await expect(h.transition('approved', LAB)).rejects.toThrow(ForbiddenException);
    expect(h.state.caseStatus).toBe('clinical_review');
    await h.transition('approved', DOCTOR); // orthodontist has cases:approve
    expect(h.state.caseStatus).toBe('approved');
  });

  it('a case outside the actor org cannot be transitioned', async () => {
    const h = makeHarness();
    await expect(h.workflow.transition({
      caseId: CASE_ID, toStatus: 'scan_review', actorId: DOCTOR.id,
      actorRole: DOCTOR.role, orgId: 'org-other',
    })).rejects.toThrow(BadRequestException);
    expect(h.state.caseStatus).toBe('draft');
  });
});

// ─── Export / manufacturing gates that ARE enforced ──────────────────────────

describe('Manufacturing export gates (enforced today)', () => {
  it('stage export fails when no aligner generation plan exists', async () => {
    const h = makeHarness();
    const res = await h.manufacturePrep.createExport(CASE_ID, ORG_ID, LAB.id, {
      exportFormat: 'zip', exportType: 'stage_models', treatmentPlanId: PLAN_ID,
    });
    expect(res.status).toBe('failed');
    expect(res.hasFile).toBe(false);
    expect(res.errorMessage).toMatch(/No aligner generation plan/i);
  });

  it('stage export fails while the generation plan is still draft', async () => {
    const h = makeHarness();
    h.seedGenPlan({ status: 'draft', stl_export_ready: false });
    const res = await h.manufacturePrep.createExport(CASE_ID, ORG_ID, LAB.id, {
      exportFormat: 'zip', exportType: 'stage_models', treatmentPlanId: PLAN_ID,
    });
    expect(res.status).toBe('failed');
    expect(res.errorMessage).toMatch(/has not been approved/i);
  });

  it('stage export fails when approved but STLs have not been generated', async () => {
    const h = makeHarness();
    h.seedGenPlan({ status: 'approved', stl_export_ready: false });
    const res = await h.manufacturePrep.createExport(CASE_ID, ORG_ID, LAB.id, {
      exportFormat: 'zip', exportType: 'stage_models', treatmentPlanId: PLAN_ID,
    });
    expect(res.status).toBe('failed');
    expect(res.errorMessage).toMatch(/Stage STL files have not been generated/i);
  });

  it('STL generation is refused while the generation plan is draft', async () => {
    const h = makeHarness();
    h.seedGenPlan({ status: 'draft' });
    await expect(h.alignerGen.generateStl(CASE_ID, ORG_ID, PLAN_ID))
      .rejects.toThrow(/Approve the generation plan/i);
  });

  it('print job for a stage is blocked before doctor approval, allowed after', async () => {
    const h = makeHarness();
    await expect(h.manufacturing.createJob(ORG_ID, LAB.id, { stageId: STAGE_ID }, LAB.email))
      .rejects.toThrow(BadRequestException);
    h.state.doctorApproval = true;
    const job = await h.manufacturing.createJob(ORG_ID, LAB.id, { stageId: STAGE_ID }, LAB.email);
    expect(job.status).toBe('queued');
  });

  it('simulated scaffold stages block both doctor approval and generation-plan approval', async () => {
    const h = makeHarness();
    h.state.caseStatus = 'planning';
    h.state.simulatedStages = true;
    h.seedGenPlan({ status: 'draft' });
    await expect(h.treatmentPlans.approvePlan(
      PLAN_ID, CASE_ID, ORG_ID, DOCTOR.id, DOCTOR.role, DOCTOR.email, 'sig',
    )).rejects.toThrow(/simulated scaffold/i);
    expect(h.state.doctorApproval).toBe(false);
    await expect(h.alignerGen.approvePlan(CASE_ID, ORG_ID, DOCTOR.id, PLAN_ID))
      .rejects.toThrow(/simulated scaffold/i);
    expect(h.state.genPlan!.status).toBe('draft');
  });

  it('doctor approval is one-shot: a second approval is rejected', async () => {
    const h = makeHarness();
    h.state.caseStatus = 'planning';
    await h.treatmentPlans.approvePlan(
      PLAN_ID, CASE_ID, ORG_ID, DOCTOR.id, DOCTOR.role, DOCTOR.email, 'sig',
    );
    await expect(h.treatmentPlans.approvePlan(
      PLAN_ID, CASE_ID, ORG_ID, DOCTOR.id, DOCTOR.role, DOCTOR.email, 'sig',
    )).rejects.toThrow(/already approved/i);
  });
});

// ─── Segmentation review / relabel sign-off ───────────────────────────────────

describe('Segmentation review and relabel sign-off', () => {
  it('rejected review keeps review_required and records the verdict', async () => {
    const h = makeHarness();
    const res = await h.segmentation.reviewJob(
      CASE_ID, ORG_ID, DOCTOR.id, JOB_ID, 'rejected', 'FDI 11 mislabelled', DOCTOR.email,
    );
    expect(res.status).toBe('review_required');
    expect(res.reviewDecision).toBe('rejected');
    expect(h.audit.log).toHaveBeenCalledWith(expect.objectContaining({
      action: 'segmentation.review.rejected',
    }));
  });

  it('a job that has not finished cannot be reviewed', async () => {
    const h = makeHarness();
    h.state.segStatus = 'processing';
    await expect(h.segmentation.reviewJob(
      CASE_ID, ORG_ID, DOCTOR.id, JOB_ID, 'approved', undefined, DOCTOR.email,
    )).rejects.toThrow(/Only completed or review_required/i);
  });

  it('an invalid review decision is rejected', async () => {
    const h = makeHarness();
    await expect(h.segmentation.reviewJob(
      CASE_ID, ORG_ID, DOCTOR.id, JOB_ID, 'maybe', undefined, DOCTOR.email,
    )).rejects.toThrow(BadRequestException);
    expect(h.state.reviewDecision).toBeNull();
  });

  it('relabel to an occupied FDI number is rejected', async () => {
    const h = makeHarness();
    await expect(h.segmentation.updateSegment(
      CASE_ID, ORG_ID, JOB_ID, 11, { newToothNumber: 21 }, DOCTOR.id,
    )).rejects.toThrow(/already has a segment/i);
    expect(h.state.segments.has(11)).toBe(true);
  });

  it('relabel to a non-FDI number is rejected', async () => {
    const h = makeHarness();
    await expect(h.segmentation.updateSegment(
      CASE_ID, ORG_ID, JOB_ID, 11, { newToothNumber: 99 }, DOCTOR.id,
    )).rejects.toThrow(/not a valid permanent-dentition FDI/i);
  });
});

// ─── Known gaps: desired rule not enforced (characterisation) ────────────────
// Desired: "manufacturing export is impossible before doctor approval", and
// segmentation sign-off gates downstream planning/manufacturing. Each test
// below documents a path that currently bypasses that rule. Fixing the gate
// should flip the corresponding test; the todos are the target assertions.

describe('KNOWN GAPS — export/approval gates not enforced (characterisation)', () => {
  it.todo('stage export is blocked before doctor approval even when STLs are ready');
  it.todo('markStlReady is blocked while the generation plan is draft');
  it.todo('print job without a stage still requires an approved plan');
  it.todo('rejected segmentation review blocks planning/manufacturing');

  it('GAP: stage export completes pre-approval if stl_export_ready is set (case draft, doctor_approval=false, gen plan draft)', async () => {
    // ManufacturePrepService.createExport only checks case existence/org and
    // stl_export_ready; it never reads case status or doctor_approval.
    const h = makeHarness();
    const { zipPath } = writeStageFixture();
    h.seedGenPlan({ status: 'draft', stl_export_ready: true, stl_export_path: zipPath });
    const res = await h.manufacturePrep.createExport(CASE_ID, ORG_ID, LAB.id, {
      exportFormat: 'zip', exportType: 'stage_models', treatmentPlanId: PLAN_ID,
    });
    expect(h.state.caseStatus).toBe('draft');
    expect(h.state.doctorApproval).toBe(false);
    expect(res.status).toBe('completed');
    expect(res.hasFile).toBe(true);
  });

  it('GAP: qa_report export completes with no generation plan and no approval', async () => {
    const h = makeHarness();
    const res = await h.manufacturePrep.createExport(CASE_ID, ORG_ID, LAB.id, {
      exportFormat: 'zip', exportType: 'qa_report', treatmentPlanId: PLAN_ID,
    });
    expect(res.status).toBe('completed');
    expect(res.manifest.deliverable).toBe('inline_json');
  });

  it('GAP: markStlReady moves a draft generation plan straight to manufacturing', async () => {
    // AlignerGenerationService.markStlReady checks path sandbox + existence
    // only; no status/approval check (unlike generateStl).
    const h = makeHarness();
    const { zipPath } = writeStageFixture();
    h.seedGenPlan({ status: 'draft' });
    const res = await h.alignerGen.markStlReady(CASE_ID, ORG_ID, PLAN_ID, zipPath);
    expect(res.status).toBe('manufacturing');
    expect(res.stlExportReady).toBe(true);
  });

  it('GAP: generation plan can be approved without doctor approval or case approval', async () => {
    const h = makeHarness();
    h.seedGenPlan({ status: 'draft' });
    const res = await h.alignerGen.approvePlan(CASE_ID, ORG_ID, LAB.id, PLAN_ID);
    expect(h.state.doctorApproval).toBe(false);
    expect(h.state.caseStatus).toBe('draft');
    expect(res.status).toBe('approved');
  });

  it('GAP: regenerating a plan resets it to draft but leaves the stale STL export ready', async () => {
    // generate() upsert sets status='draft' but does not clear
    // stl_export_ready/stl_export_path, so the old export stays downloadable.
    const h = makeHarness();
    const { zipPath } = writeStageFixture();
    await h.alignerGen.generate(CASE_ID, ORG_ID, DOCTOR.id, PLAN_ID, {});
    await h.alignerGen.approvePlan(CASE_ID, ORG_ID, DOCTOR.id, PLAN_ID);
    await h.alignerGen.markStlReady(CASE_ID, ORG_ID, PLAN_ID, zipPath);
    const regenerated = await h.alignerGen.generate(CASE_ID, ORG_ID, DOCTOR.id, PLAN_ID, {});
    expect(regenerated.status).toBe('draft');
    expect(regenerated.stlExportReady).toBe(true);
    const res = await h.manufacturePrep.createExport(CASE_ID, ORG_ID, LAB.id, {
      exportFormat: 'zip', exportType: 'stage_models', treatmentPlanId: PLAN_ID,
    });
    expect(res.status).toBe('completed');
  });

  it('GAP: print job without a stageId queues with no approval check', async () => {
    const h = makeHarness();
    const job = await h.manufacturing.createJob(ORG_ID, LAB.id, {}, LAB.email);
    expect(h.state.doctorApproval).toBe(false);
    expect(job.status).toBe('queued');
  });

  it('GAP: rejected segmentation review does not block segmentation -> planning', async () => {
    // review_decision is recorded but nothing downstream reads it:
    // WorkflowService transitions and TreatmentPlansService.approvePlan
    // never check segmentation review state.
    const h = makeHarness();
    h.state.caseStatus = 'segmentation';
    await h.segmentation.reviewJob(
      CASE_ID, ORG_ID, DOCTOR.id, JOB_ID, 'rejected', 'Unsafe labels', DOCTOR.email,
    );
    await h.transition('planning');
    expect(h.state.caseStatus).toBe('planning');
    expect(h.state.reviewDecision).toBe('rejected');
  });

  it('GAP: doctor approval succeeds from draft; case status silently stays draft', async () => {
    // approvePlan sets doctor_approval, then tries planning->clinical_review;
    // from draft that transition fails and is only logged.
    const h = makeHarness();
    const res = await h.treatmentPlans.approvePlan(
      PLAN_ID, CASE_ID, ORG_ID, DOCTOR.id, DOCTOR.role, DOCTOR.email, 'sig',
    );
    expect(res.doctorApproval).toBe(true);
    expect(h.state.caseStatus).toBe('draft');
  });
});
