/**
 * Multi-tenant isolation regression tests (tracker #2).
 *
 * Tenant model: an organization contains workspaces (clinics). Patients and
 * cases are scoped by AccessScope (workspace for most roles, org-wide only
 * for admin/super_admin); scans, segmentation, plans and manufacturing
 * exports are scoped by organization_id. These tests use a recording mock
 * pool and assert, for cross-tenant access attempts, that:
 *
 *   1. the SQL sent to Postgres carries the tenant predicate bound to the
 *      CALLER's org/workspace (never the resource owner's),
 *   2. an empty scoped result surfaces as 404/403 (existence is not leaked),
 *   3. no mutating query is issued after a failed ownership check.
 *
 * They complement the per-service specs, which mostly test happy paths.
 * Note the known limitation they do NOT cover: org-scoped resources (scans,
 * plans, exports, …) are not workspace-scoped, so two clinics inside one
 * organization can reach each other's cases through those routes. Patients/
 * cases routes do enforce workspace scope. See PR description / tracker #2.
 */
import { ForbiddenException, NotFoundException, UnauthorizedException } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';
import { buildScope, scopeColumn, scopeValue } from './access-scope';
import { AuthGuard, type AuthUser } from '../auth/auth.guard';
import { PatientsService } from '../patients/patients.service';
import { CasesService } from '../cases/cases.service';
import { ScansService } from '../scans/scans.service';
import { ManufacturePrepService } from '../manufacture-prep/manufacture-prep.service';
import { OrganizationsService } from '../organizations/organizations.service';

const ORG_A = 'org-aaaaaaaa';
const ORG_B = 'org-bbbbbbbb';
const WS_A = 'ws-aaaaaaaa';
const WS_B = 'ws-bbbbbbbb';
const PATIENT_ID = 'pat-11111111';
const CASE_ID = 'case-11111111';
const SCAN_ID = 'scan-11111111';
const EXPORT_ID = 'exp-11111111';

/** Recording pool: returns queued row-sets, [] once the queue is empty. */
function makePool(queue: unknown[][] = []) {
  const calls: { sql: string; params: unknown[] }[] = [];
  let i = 0;
  return {
    calls,
    query: jest.fn(async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params });
      const rows = queue[i++] ?? [];
      return { rows, rowCount: rows.length };
    }),
  };
}

const audit = () => ({ log: jest.fn(async () => undefined) });
const crypto = () => ({
  encrypt: jest.fn((v: string | null | undefined) => (v != null ? `enc:${v}` : null)),
  decrypt: jest.fn((v: string | null | undefined) =>
    v != null ? String(v).replace('enc:', '') : null,
  ),
});

function user(overrides: Partial<AuthUser>): AuthUser {
  return {
    id: 'user-1',
    email: 'user@example.test',
    role: 'orthodontist',
    name: 'Test User',
    orgId: ORG_A,
    workspaceId: WS_A,
    jti: 'jti-1',
    ...overrides,
  };
}

// ─── buildScope: who gets which tenant boundary ──────────────────────────────

describe('buildScope', () => {
  it('workspace-assigned clinician is workspace-scoped', () => {
    expect(buildScope(user({}))).toEqual({ kind: 'workspace', orgId: ORG_A, workspaceId: WS_A });
  });

  it('admin without a workspace is org-scoped', () => {
    expect(buildScope(user({ role: 'admin', workspaceId: null }))).toEqual({
      kind: 'org',
      orgId: ORG_A,
    });
  });

  it('super_admin with an org but no workspace is org-scoped', () => {
    expect(buildScope(user({ role: 'super_admin', workspaceId: null }))).toEqual({
      kind: 'org',
      orgId: ORG_A,
    });
  });

  it.each(['orthodontist', 'dentist', 'resident', 'lab_technician', 'executive', 'doctor', 'staff'])(
    '%s without a workspace assignment gets no scope (401), not org-wide access',
    (role) => {
      expect(() => buildScope(user({ role, workspaceId: null }))).toThrow(UnauthorizedException);
    },
  );

  it('workspace without an organization is rejected', () => {
    expect(() => buildScope(user({ orgId: null }))).toThrow(UnauthorizedException);
  });

  it('no org and no workspace is rejected even for super_admin', () => {
    expect(() =>
      buildScope(user({ role: 'super_admin', orgId: null, workspaceId: null })),
    ).toThrow(UnauthorizedException);
  });

  it('scopeColumn/scopeValue bind the caller tenant, not a resource tenant', () => {
    const ws = buildScope(user({}));
    expect(scopeColumn(ws, 'p')).toBe('p.workspace_id');
    expect(scopeValue(ws)).toBe(WS_A);
    const org = buildScope(user({ role: 'admin', workspaceId: null }));
    expect(scopeColumn(org, 'p')).toBe('p.organization_id');
    expect(scopeValue(org)).toBe(ORG_A);
  });
});

// ─── AuthGuard: unauthenticated requests are rejected ────────────────────────

describe('AuthGuard', () => {
  function context(request: Record<string, unknown>): ExecutionContext {
    return {
      switchToHttp: () => ({ getRequest: () => request }),
    } as unknown as ExecutionContext;
  }

  it('rejects a request with no cookie and no bearer token', async () => {
    const guard = new AuthGuard({ verifyToken: jest.fn() } as never);
    await expect(
      guard.canActivate(context({ cookies: {}, headers: {} })),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('rejects an invalid/expired token', async () => {
    const verifyToken = jest.fn(async () => {
      throw new UnauthorizedException('Invalid token');
    });
    const guard = new AuthGuard({ verifyToken } as never);
    await expect(
      guard.canActivate(
        context({ cookies: {}, headers: { authorization: 'Bearer not-a-real-token' } }),
      ),
    ).rejects.toThrow(UnauthorizedException);
    expect(verifyToken).toHaveBeenCalledWith('not-a-real-token');
  });

  it('attaches the token tenant claims (org + workspace) to the request', async () => {
    const verifyToken = jest.fn(async () => ({
      sub: 'user-1',
      email: 'user@example.test',
      role: 'orthodontist',
      name: 'Test User',
      orgId: ORG_A,
      workspaceId: WS_A,
      jti: 'jti-1',
    }));
    const guard = new AuthGuard({ verifyToken } as never);
    const request: Record<string, unknown> = {
      cookies: { mo_session: 'cookie-token' },
      headers: {},
    };
    await expect(guard.canActivate(context(request))).resolves.toBe(true);
    expect(request.user).toMatchObject({ orgId: ORG_A, workspaceId: WS_A, role: 'orthodontist' });
  });
});

// ─── Patients: cross-org and cross-workspace ─────────────────────────────────

describe('PatientsService tenant isolation', () => {
  const svc = (pool: ReturnType<typeof makePool>) =>
    new PatientsService(pool as never, audit() as never, crypto() as never);

  it('org-scoped read of another org\'s patient is 404 and binds caller org', async () => {
    const pool = makePool([[]]); // scoped query finds nothing for ORG_B caller
    await expect(
      svc(pool).findOneByScope(PATIENT_ID, { kind: 'org', orgId: ORG_B }),
    ).rejects.toThrow(NotFoundException);
    expect(pool.calls).toHaveLength(1);
    expect(pool.calls[0].sql).toMatch(/p\.organization_id = \$2/);
    expect(pool.calls[0].params).toEqual([PATIENT_ID, ORG_B]);
  });

  it('workspace-scoped read of another clinic\'s patient is 404 and binds caller workspace', async () => {
    const pool = makePool([[]]);
    await expect(
      svc(pool).findOneByScope(PATIENT_ID, { kind: 'workspace', orgId: ORG_A, workspaceId: WS_B }),
    ).rejects.toThrow(NotFoundException);
    expect(pool.calls[0].sql).toMatch(/p\.workspace_id = \$2/);
    expect(pool.calls[0].params).toEqual([PATIENT_ID, WS_B]);
  });

  it('cross-tenant update issues no UPDATE after the failed ownership check', async () => {
    const pool = makePool([[]]);
    await expect(
      svc(pool).updateByScope(
        PATIENT_ID,
        { kind: 'workspace', orgId: ORG_A, workspaceId: WS_B },
        'user-1',
        { firstName: 'Mallory' },
      ),
    ).rejects.toThrow(NotFoundException);
    expect(pool.calls.some((c) => /^\s*UPDATE/i.test(c.sql))).toBe(false);
  });

  it('workspace list is filtered by caller workspace only', async () => {
    const pool = makePool([[]]);
    await svc(pool).findAllByScope({ kind: 'workspace', orgId: ORG_A, workspaceId: WS_A });
    expect(pool.calls[0].sql).toMatch(/p\.workspace_id = \$1/);
    expect(pool.calls[0].params[0]).toBe(WS_A);
    expect(pool.calls[0].params).not.toContain(WS_B);
  });
});

// ─── Cases: cross-org and cross-workspace ────────────────────────────────────

describe('CasesService tenant isolation', () => {
  const svc = (pool: ReturnType<typeof makePool>) =>
    new CasesService(
      pool as never,
      audit() as never,
      { allowedTransitions: jest.fn(() => []), getHistory: jest.fn(async () => []) } as never,
      crypto() as never,
      { create: jest.fn(async () => undefined) } as never,
    );

  it('workspace-scoped read of another clinic\'s case is 404 and binds caller workspace', async () => {
    const pool = makePool([[]]);
    await expect(
      svc(pool).findOneByScope(CASE_ID, { kind: 'workspace', orgId: ORG_A, workspaceId: WS_B }),
    ).rejects.toThrow(NotFoundException);
    expect(pool.calls).toHaveLength(1);
    expect(pool.calls[0].sql).toMatch(/c\.workspace_id = \$2/);
    expect(pool.calls[0].params).toEqual([CASE_ID, WS_B]);
  });

  it('org-scoped read of another org\'s case is 404 and binds caller org', async () => {
    const pool = makePool([[]]);
    await expect(
      svc(pool).findOneByScope(CASE_ID, { kind: 'org', orgId: ORG_B }),
    ).rejects.toThrow(NotFoundException);
    expect(pool.calls[0].sql).toMatch(/p\.organization_id = \$2/);
    expect(pool.calls[0].params).toEqual([CASE_ID, ORG_B]);
  });

  it('cross-tenant update issues no UPDATE after the failed ownership check', async () => {
    const pool = makePool([[]]);
    await expect(
      svc(pool).updateByScope(
        CASE_ID,
        { kind: 'org', orgId: ORG_B },
        'user-1',
        { notes: 'tampered' },
      ),
    ).rejects.toThrow(NotFoundException);
    expect(pool.calls.some((c) => /^\s*UPDATE/i.test(c.sql))).toBe(false);
  });

  it('case list binds caller scope as the first parameter', async () => {
    const pool = makePool([[]]);
    await svc(pool).findAll({ kind: 'workspace', orgId: ORG_A, workspaceId: WS_A });
    expect(pool.calls[0].sql).toMatch(/c\.workspace_id = \$1/);
    expect(pool.calls[0].params[0]).toBe(WS_A);
  });
});

// ─── Scans: cross-org ────────────────────────────────────────────────────────

describe('ScansService tenant isolation', () => {
  it('reading a scan under another org\'s case is 404 before any scan query', async () => {
    const pool = makePool([[]]); // verifyCaseOwnership finds nothing for ORG_B
    const svc = new ScansService(pool as never);
    await expect(svc.findById(CASE_ID, SCAN_ID, ORG_B)).rejects.toThrow(NotFoundException);
    expect(pool.calls).toHaveLength(1);
    expect(pool.calls[0].sql).toMatch(/p\.organization_id = \$2/);
    expect(pool.calls[0].params).toEqual([CASE_ID, ORG_B]);
  });

  it('listing scans for another org\'s case is 404', async () => {
    const pool = makePool([[]]);
    const svc = new ScansService(pool as never);
    await expect(svc.findByCaseId(CASE_ID, ORG_B)).rejects.toThrow(NotFoundException);
    expect(pool.calls).toHaveLength(1);
  });

  it('scan file download does not leak the path when the owning org differs', async () => {
    const pool = makePool([
      [{ file_path: '/app/uploads/secret.stl', original_filename: 'secret.stl', file_format: 'stl', organization_id: ORG_A }],
    ]);
    const svc = new ScansService(pool as never);
    await expect(svc.getScanFile(CASE_ID, SCAN_ID, ORG_B)).rejects.toThrow(NotFoundException);
  });
});

// ─── Manufacturing exports: cross-org ────────────────────────────────────────

describe('ManufacturePrepService tenant isolation', () => {
  it('listing exports for another org\'s case is 404 before any export query', async () => {
    const pool = makePool([[]]); // verifyCase finds nothing for ORG_B
    const svc = new ManufacturePrepService(pool as never);
    await expect(svc.listExports(CASE_ID, ORG_B)).rejects.toThrow(NotFoundException);
    expect(pool.calls).toHaveLength(1);
    expect(pool.calls[0].sql).toMatch(/organization_id = \$2/);
    expect(pool.calls[0].params).toEqual([CASE_ID, ORG_B]);
  });

  it('reading an export under another org\'s case is 404', async () => {
    const pool = makePool([[]]);
    const svc = new ManufacturePrepService(pool as never);
    await expect(svc.getExport(CASE_ID, ORG_B, EXPORT_ID)).rejects.toThrow(NotFoundException);
    expect(pool.calls).toHaveLength(1);
  });

  it('creating an export for another org\'s case inserts nothing', async () => {
    const pool = makePool([[]]);
    const svc = new ManufacturePrepService(pool as never);
    await expect(
      svc.createExport(CASE_ID, ORG_B, 'user-1', { exportType: 'aligner_models', exportFormat: 'stl' }),
    ).rejects.toThrow(NotFoundException);
    expect(pool.calls.some((c) => /INSERT/i.test(c.sql))).toBe(false);
  });

  it('export download for another org\'s case is 404', async () => {
    const pool = makePool([[]]);
    const svc = new ManufacturePrepService(pool as never);
    await expect(svc.getExportFile(CASE_ID, ORG_B, EXPORT_ID)).rejects.toThrow(NotFoundException);
    expect(pool.calls).toHaveLength(1);
  });
});

// ─── Organizations: membership boundary ──────────────────────────────────────

describe('OrganizationsService tenant isolation', () => {
  it.each(['getOrganization', 'getMembers', 'getWorkspaces'] as const)(
    '%s rejects a non-member before reading org data',
    async (method) => {
      const pool = makePool([[]]); // no membership row
      const svc = new OrganizationsService(pool as never);
      await expect(svc[method]('user-1', ORG_B)).rejects.toThrow(ForbiddenException);
      expect(pool.calls).toHaveLength(1);
      expect(pool.calls[0].sql).toMatch(/organization_memberships/);
      expect(pool.calls[0].params).toEqual(['user-1', ORG_B]);
    },
  );
});
