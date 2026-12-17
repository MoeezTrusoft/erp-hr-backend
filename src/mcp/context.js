import { mcpCtx } from "../lib/requestContext.js";
export { mcpCtx };

// HR-REC-KIOSK: candidate-facing pre-interview test tools. The candidate has no
// ERP account, so the gateway forwards these with a verified service JWT but no
// user or tenant. Only these names may run that way; each one resolves its own
// tenant from the one-time code/link it is given (preInterviewTest.service.js).
// Kept here (not imported from the tool module) so this security list is
// visible next to the check that uses it.
export const PUBLIC_KIOSK_TOOLS = new Set([
  "hr_kiosk_test_open",
  "hr_kiosk_test_start",
  "hr_kiosk_test_answer",
  "hr_kiosk_test_submit",
]);

// HR-REC-JD: the temporary careers portal. Same rule: no user, and each tool
// resolves its one company from the signed portal token (jdMatching.service.js).
export const PUBLIC_PORTAL_TOOLS = new Set([
  "hr_portal_jobs_list",
  "hr_portal_job_get",
  "hr_portal_apply",
]);

// HR-REC-INVITE: the candidate's pick-a-slot page. Same rule: no user, and each
// tool resolves its one company from the private invitation link token
// (interviewScheduling.service.js; only an HMAC of the token is stored).
export const PUBLIC_INVITE_TOOLS = new Set([
  "hr_interview_invite_open",
  "hr_interview_invite_book",
]);

const publicKioskCall = (req) =>
  req.body?.method === "tools/call" &&
  (PUBLIC_KIOSK_TOOLS.has(req.body?.params?.name) ||
    PUBLIC_PORTAL_TOOLS.has(req.body?.params?.name) ||
    PUBLIC_INVITE_TOOLS.has(req.body?.params?.name));

export function getCtx() {
  const ctx = mcpCtx.getStore();
  if (!ctx?.user) throw Object.assign(new Error("Unauthenticated"), { status: 401 });
  return ctx;
}

export function buildContextFromHeaders(req) {
  // SEC-5 / X-02 (MCP twin of the HR-03 REST fix): the tenant and the admin
  // flag are IDENTITY that must come from the VERIFIED service-JWT claim
  // (populated on req.internalService by internalServiceGuard, which runs
  // before this router — see app.js "/mcp" mount), NEVER from the spoofable
  // x-tenant-id / x-is-admin request headers. A mesh peer holding a valid
  // service JWT for tenant A could otherwise set x-tenant-id:<tenantB> +
  // x-is-admin:true and escalate cross-tenant + reveal C4 PII (salary/bank/
  // IBAN/NTN). Mirroring internalService.middleware.js lines 65-72, we take the
  // tenant from the verified claim only (opaque RBAC Company.uuid STRING). F-06
  // rejects an absent/non-UUID claim in internalServiceGuard before this router.
  const verified = req.internalService;
  const rawTenant = verified?.tenantId;
  const tenantId = typeof rawTenant === "string" && rawTenant.trim() ? rawTenant.trim() : null;

  // F-06 / DEFECT_AUTH: a request that reaches the HR /mcp router with no
  // verified service identity (no claims object and/or no tenant claim) is
  // UNAUTHENTICATED. internalServiceGuard is supposed to reject this before the
  // router (per the header comment), but we enforce it here as defense-in-depth
  // so a missing/empty `internalService` can never be treated as an
  // authenticated, tenant-scoped caller. Without this, getCtx()'s `!ctx?.user`
  // check never fires (buildContextFromHeaders always returned a truthy `user`
  // even with null tenantId), so every protected tool would have served
  // unauthenticated traffic. Throw 401 — the outer router catch renders it
  // leak-safe via normalizeError.
  // A public kiosk tool still needs the gateway's verified service JWT, but no
  // user: it runs with user = null and NO tenant, whatever the claims say, so a
  // logged-in caller's identity can never leak into a candidate call.
  if (verified?.claims && publicKioskCall(req)) {
    const rawCorrelationId = req.headers["x-correlation-id"] || req.correlationId;
    return {
      user: null,
      permissions: [],
      publicKiosk: true,
      correlationId: typeof rawCorrelationId === "string" && rawCorrelationId.trim() ? rawCorrelationId.trim() : undefined,
      actorVerified: false,
    };
  }
  if (!verified?.claims || !tenantId) {
    throw Object.assign(new Error("Unauthenticated: missing verified service identity"), { status: 401 });
  }
  // SEC-5: x-is-admin is client-forgeable and is NOT honored as authority.
  // The verified service-JWT carries `admin: true` when the caller IS an RBAC
  // admin (serviceJwt.js:219), so we read it from the verified claims — NOT
  // from the spoofable x-is-admin header.
  const claims = verified?.claims || {};
  const isAdmin = claims.admin === true || claims.isAdmin === true;
  const rawScope = claims.scope ?? claims.permissions;
  const permissions = Array.isArray(rawScope)
    ? rawScope.filter((item) => typeof item === "string")
    : typeof rawScope === "string"
      ? rawScope.split(/[\s,]+/).filter(Boolean)
      : [];
  // A.5: the request correlation id (minted by attachCorrelationId on the edge)
  // so an emitted EventEnvelope.correlationId chains HTTP → event end-to-end.
  const rawCorrelation = req.headers["x-correlation-id"] || req.correlationId;
  const correlationId =
    typeof rawCorrelation === "string" && rawCorrelation.trim() ? rawCorrelation.trim() : undefined;

  return {
    user: {
      userId: claims.userId ?? claims.uid ?? null,
      email: claims.email ?? claims.userEmail ?? null,
      roles: Array.isArray(claims.roles) ? claims.roles : [],
      isAdmin,
      employeeId: claims.employeeId ?? claims.eid ?? null,
      tenantId,
    },
    permissions,
    correlationId,
    actorVerified: true,
    servicePrincipal: claims.sub ?? claims.actor?.id ?? claims.iss,
  };
}
