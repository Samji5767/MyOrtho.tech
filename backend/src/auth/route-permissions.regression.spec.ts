/**
 * Route-permission regression tests (tracker #2).
 *
 * Why this exists: a previous fix found segmentation routes shipped with no
 * permission checks at all. Unit tests for PermissionsGuard/hasPermission
 * (permissions.spec.ts) cannot catch that class of bug, because they never
 * look at whether a route actually declares a guard/permission. This spec
 * statically audits every HTTP handler in every *.controller.ts under src/
 * and fails when:
 *
 *   - a route has no AuthGuard and is not on the explicit public allowlist,
 *   - a route has AuthGuard but no PermissionsGuard + @RequirePermission and
 *     is not on the explicit auth-only allowlist (with a written reason),
 *   - a mutating verb (POST/PUT/PATCH/DELETE) is guarded only by a
 *     `*:read` permission (e.g. via a class-level decorator),
 *   - a @RequirePermission value is not a known Permission,
 *   - an allowlist entry goes stale (route removed or since fixed), so the
 *     allowlists cannot silently rot.
 *
 * Adding a new route therefore forces a deliberate choice: declare a
 * permission, or add an allowlist entry explaining why not.
 */
import * as fs from 'fs';
import * as path from 'path';
import { ALL_PERMISSIONS, hasPermission, type Permission } from './permissions';

// ─── Allowlists ───────────────────────────────────────────────────────────────
// Key: `ControllerClass.handler`. Value: why this route is exempt.
// KNOWN GAP entries are deliberate, documented weaknesses — not endorsements.
// Fixing one means deleting its entry here (the stale-entry test enforces it).

const PUBLIC_ROUTES: Record<string, string> = {
  // Auth lifecycle: must be reachable without a session. login/register/
  // verify/resend/forgot/reset are throttled; session/onboarding/profile/
  // resendVerification/me verify the session token manually in the handler.
  'AuthController.login': 'credential login (throttled)',
  'AuthController.logout': 'clears session cookie; revokes token if present',
  'AuthController.session': 'manual token verification in handler',
  'AuthController.register': 'self-service signup (throttled)',
  'AuthController.onboarding': 'manual token verification in handler',
  'AuthController.updateProfile': 'manual token verification in handler',
  'AuthController.verifyEmail': 'email verification token is the credential (throttled)',
  'AuthController.resendVerification': 'manual token verification in handler (throttled)',
  'AuthController.forgotPassword': 'password-reset request (throttled, enumeration-safe)',
  'AuthController.resetPassword': 'reset token is the credential (throttled)',
  'MeController.me': 'manual token verification in handler',
  // Platform / marketing surface.
  'BillingController.getPlans': 'public pricing plans',
  'BillingController.stripeWebhook': 'Stripe signature verification in service',
  'VersionController.getVersion': 'build version, no tenant data',
  'VersionController.healthWithVersion': 'health/version, no tenant data',
  'HealthController.getHealth': 'liveness probe',
  'HealthController.getReadiness': 'readiness probe',
  'OrgBrandingController.getPublic': 'white-label config by domain/orgId, pre-login',
};

const AUTH_ONLY_ROUTES: Record<string, string> = {
  // Admin: manual requireSuperAdmin()/requireAdmin() role checks in handler.
  'AdminController.getStats': 'manual super_admin check',
  'AdminController.listUsers': 'manual super_admin check',
  'AdminController.inviteUser': 'manual admin/super_admin + org check',
  'AdminController.updateRole': 'manual super_admin, or admin scoped to own org',
  'AdminController.setActive': 'manual super_admin check',
  'AdminController.listOrgs': 'manual super_admin check',
  'AdminController.grantCredits': 'manual super_admin check',
  'AdminController.getRevenue': 'manual super_admin check',
  'AdminController.listFlags': 'manual super_admin check',
  'AdminController.upsertFlag': 'manual super_admin check',
  'AdminController.getMyOrg': 'manual admin/super_admin + own-org check',
  'AdminController.updateMyOrg': 'manual admin/super_admin + own-org check',
  'AdminController.getPilotOps': 'manual super_admin check',
  'AdminController.listAudit': 'manual super_admin check',
  // Billing: scoped to the caller\'s own org, but no role restriction.
  'BillingController.getSubscription': 'own-org subscription read',
  'BillingController.createCheckout':
    'KNOWN GAP: any authenticated role in the org can start checkout; consider admin:settings',
  'BillingController.createPortal':
    'KNOWN GAP: any authenticated role in the org can open the billing portal; consider admin:settings',
  // Notifications: strictly the caller\'s own rows (userId + orgId scoped).
  'NotificationsController.list': 'own notifications only',
  'NotificationsController.unreadCount': 'own notifications only',
  'NotificationsController.markRead': 'own notifications only',
  'NotificationsController.markAllRead': 'own notifications only',
  'NotificationsController.dismiss': 'own notifications only',
  'NotificationsController.getPrefs': 'own preferences only',
  'NotificationsController.setPrefs': 'own preferences only',
  // Org branding: read is own-org; write has a manual role allowlist.
  'OrgBrandingController.get': 'own-org branding read',
  'OrgBrandingController.update': 'manual super_admin/admin/clinical_director check, own org',
  // Org locations: own-org scoped, but writes have no role restriction.
  'OrgLocationsController.list': 'own-org locations read',
  'OrgLocationsController.create':
    'KNOWN GAP: any authenticated role can create org locations; consider admin:settings',
  'OrgLocationsController.update':
    'KNOWN GAP: any authenticated role can update org locations; consider admin:settings',
  // Organizations: membership verified server-side in the service.
  'OrganizationsController.listMyOrganizations': 'membership-scoped list',
  'OrganizationsController.getOrganization': 'membership verified in service',
  'OrganizationsController.getMembers': 'membership verified in service',
  'OrganizationsController.getWorkspaces': 'membership verified in service',
};

// ─── Static route discovery ───────────────────────────────────────────────────

interface RouteInfo {
  file: string;
  line: number;
  controller: string;
  handler: string;
  verb: string;
  routePath: string;
  hasAuthGuard: boolean;
  hasPermissionsGuard: boolean;
  permission: string | null;
}

const SRC_DIR = path.join(__dirname, '..');
const ROUTE_DECORATOR = /^@(Get|Post|Put|Patch|Delete)\((.*)\)$/;

function controllerFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return controllerFiles(full);
    return entry.name.endsWith('.controller.ts') ? [full] : [];
  });
}

function discoverRoutes(): RouteInfo[] {
  const routes: RouteInfo[] = [];
  for (const file of controllerFiles(SRC_DIR).sort()) {
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    let controller = '';
    let classDecorators: string[] = [];
    let pending: { line: number; text: string }[] = [];

    lines.forEach((raw, idx) => {
      const text = raw.trim();
      if (text.startsWith('@')) {
        pending.push({ line: idx + 1, text });
        return;
      }
      const classMatch = /^export class (\w+)/.exec(text);
      if (classMatch) {
        controller = classMatch[1];
        classDecorators = pending.map((d) => d.text);
        pending = [];
        return;
      }
      const handlerMatch = /^(?:async\s+)?(\w+)\s*\(/.exec(text);
      const routeDecorator = pending.find((d) => ROUTE_DECORATOR.test(d.text));
      if (handlerMatch && routeDecorator) {
        const [, verb, routePath] = ROUTE_DECORATOR.exec(routeDecorator.text)!;
        const methodDecorators = pending.map((d) => d.text);
        const guards = [...classDecorators, ...methodDecorators]
          .filter((d) => d.startsWith('@UseGuards'))
          .join(' ');
        // Method-level @RequirePermission overrides class-level (Reflector
        // getAllAndOverride semantics in PermissionsGuard).
        let permission: string | null = null;
        for (const d of [...methodDecorators, ...classDecorators]) {
          const m = /@RequirePermission\('([^']+)'\)/.exec(d);
          if (m) {
            permission = m[1];
            break;
          }
        }
        routes.push({
          file: path.relative(SRC_DIR, file),
          line: routeDecorator.line,
          controller,
          handler: handlerMatch[1],
          verb: verb.toUpperCase(),
          routePath: routePath.replace(/^['"]|['"]$/g, ''),
          hasAuthGuard: guards.includes('AuthGuard'),
          hasPermissionsGuard: guards.includes('PermissionsGuard'),
          permission,
        });
        pending = [];
        return;
      }
      if (text && !text.startsWith('//') && !text.startsWith('*')) {
        pending = [];
      }
    });
  }
  return routes;
}

const routes = discoverRoutes();
const key = (r: RouteInfo) => `${r.controller}.${r.handler}`;
const describeRoute = (r: RouteInfo) =>
  `${r.file}:${r.line} ${r.verb} ${key(r)} ('${r.routePath}')`;

// ─── Audit assertions ─────────────────────────────────────────────────────────

describe('route permission audit (all controllers)', () => {
  it('discovers the full route surface (parser sanity check)', () => {
    // 150 routes at time of writing; a big drop means the parser broke,
    // not that routes were deleted.
    expect(routes.length).toBeGreaterThanOrEqual(140);
    expect(new Set(routes.map((r) => r.controller)).size).toBeGreaterThanOrEqual(20);
  });

  it('every non-public route is behind AuthGuard', () => {
    const offenders = routes
      .filter((r) => !r.hasAuthGuard && !(key(r) in PUBLIC_ROUTES))
      .map(describeRoute);
    expect(offenders).toEqual([]);
  });

  it('every authenticated route declares a permission or is allowlisted auth-only', () => {
    const offenders = routes
      .filter(
        (r) =>
          r.hasAuthGuard &&
          !(r.hasPermissionsGuard && r.permission) &&
          !(key(r) in AUTH_ONLY_ROUTES),
      )
      .map(describeRoute);
    expect(offenders).toEqual([]);
  });

  it('PermissionsGuard and @RequirePermission always appear together', () => {
    const offenders = routes
      .filter((r) => r.hasPermissionsGuard !== Boolean(r.permission))
      .map(describeRoute);
    expect(offenders).toEqual([]);
  });

  it('every declared permission is a known Permission', () => {
    const offenders = routes
      .filter((r) => r.permission && !ALL_PERMISSIONS.includes(r.permission as Permission))
      .map((r) => `${describeRoute(r)} -> ${r.permission}`);
    expect(offenders).toEqual([]);
  });

  it('no mutating route is guarded only by a *:read permission', () => {
    const offenders = routes
      .filter(
        (r) =>
          ['POST', 'PUT', 'PATCH', 'DELETE'].includes(r.verb) &&
          r.permission?.endsWith(':read'),
      )
      .map((r) => `${describeRoute(r)} -> ${r.permission}`);
    expect(offenders).toEqual([]);
  });

  it('no read route requires a write/approve/delete permission', () => {
    const offenders = routes
      .filter(
        (r) =>
          r.verb === 'GET' &&
          r.permission &&
          /:(write|approve|delete|manage|send_to_manufacturing)$/.test(r.permission),
      )
      .map((r) => `${describeRoute(r)} -> ${r.permission}`);
    expect(offenders).toEqual([]);
  });

  it('public allowlist is exact (no stale or newly-guarded entries)', () => {
    const actual = routes.filter((r) => !r.hasAuthGuard).map(key).sort();
    expect(actual).toEqual(Object.keys(PUBLIC_ROUTES).sort());
  });

  it('auth-only allowlist is exact (fixing a gap must remove its entry)', () => {
    const actual = routes
      .filter((r) => r.hasAuthGuard && !r.permission)
      .map(key)
      .sort();
    expect(actual).toEqual(Object.keys(AUTH_ONLY_ROUTES).sort());
  });

  it('segmentation routes are all permission-guarded (original regression)', () => {
    const seg = routes.filter((r) => r.file.startsWith('segmentation/'));
    expect(seg.length).toBeGreaterThanOrEqual(15);
    for (const r of seg) {
      expect({ route: describeRoute(r), auth: r.hasAuthGuard, perm: r.permission }).toEqual({
        route: describeRoute(r),
        auth: true,
        perm: expect.stringMatching(/^cases:(read|write|approve)$/),
      });
    }
  });

  it('scan and segment-job routes are all permission-guarded', () => {
    const scans = routes.filter((r) => r.file.startsWith('scans/'));
    expect(scans.length).toBeGreaterThanOrEqual(8);
    expect(scans.every((r) => r.hasAuthGuard && r.hasPermissionsGuard && r.permission)).toBe(true);
  });
});

// ─── Representative role access, tied to the actual declared permissions ─────

describe('representative routes: role access follows declared permission', () => {
  const byKey = new Map(routes.map((r) => [key(r), r]));
  const permOf = (k: string): Permission => {
    const route = byKey.get(k);
    if (!route?.permission) throw new Error(`route ${k} has no declared permission`);
    return route.permission as Permission;
  };

  const cases: { route: string; allowed: string[]; denied: string[] }[] = [
    {
      route: 'PatientsController.createPatient',
      allowed: ['super_admin', 'admin', 'orthodontist'],
      denied: ['dentist', 'resident', 'lab_manager', 'lab_technician', 'executive'],
    },
    {
      route: 'PatientsController.getPatients',
      allowed: ['super_admin', 'admin', 'orthodontist', 'dentist', 'resident'],
      denied: ['lab_manager', 'lab_technician', 'executive'],
    },
    {
      route: 'CasesController.approveCase',
      allowed: ['super_admin', 'admin', 'clinical_director', 'orthodontist', 'vp_clinical'],
      denied: ['dentist', 'resident', 'lab_manager', 'executive'],
    },
    {
      route: 'SegmentationController.review',
      allowed: ['super_admin', 'admin', 'orthodontist'],
      denied: ['dentist', 'resident', 'lab_technician', 'executive'],
    },
    {
      // Regression: these mutations previously inherited the class-level
      // manufacturing:read, letting read-only roles change job state.
      route: 'ManufacturingController.updateStatus',
      allowed: ['super_admin', 'lab_manager', 'lab_technician', 'vp_manufacturing'],
      denied: ['admin', 'clinical_director', 'orthodontist', 'executive'],
    },
    {
      route: 'ManufacturingController.cancelJob',
      allowed: ['super_admin', 'lab_manager', 'lab_technician'],
      denied: ['admin', 'clinical_director', 'resident'],
    },
    {
      route: 'ManufacturingController.listJobs',
      allowed: ['super_admin', 'admin', 'clinical_director', 'lab_technician'],
      denied: ['orthodontist', 'dentist', 'executive'],
    },
    {
      route: 'BackgroundJobsController.list',
      allowed: ['super_admin', 'admin'],
      denied: ['clinical_director', 'orthodontist', 'lab_manager', 'executive'],
    },
    {
      route: 'AuditController.listEvents',
      allowed: ['super_admin', 'admin', 'clinical_director', 'executive'],
      denied: ['orthodontist', 'dentist', 'resident', 'lab_technician'],
    },
  ];

  for (const { route, allowed, denied } of cases) {
    it(`${route} (${'declared permission'})`, () => {
      const permission = permOf(route);
      for (const role of allowed) {
        expect({ route, role, permission, ok: hasPermission(role, permission) }).toEqual({
          route, role, permission, ok: true,
        });
      }
      for (const role of denied) {
        expect({ route, role, permission, ok: hasPermission(role, permission) }).toEqual({
          route, role, permission, ok: false,
        });
      }
    });
  }
});
